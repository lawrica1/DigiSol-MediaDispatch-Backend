/**
 * Billing domain over Postgres, shared by the API and the worker.
 *
 * - Credit ledger: append-only (the app role cannot update or delete rows). Every change takes a transaction-scoped
 *   advisory lock per organisation and credit kind, so two debits never read the same balance.
 * - Settlement: the only place a payment changes status. It follows the payment state machine, writes a payment
 *   event, and on success credits the pack and issues the paid invoice, once (a repeated callback changes nothing).
 * - Webhook processing and reconciliation: Campay and Fapshi callbacks are only hints and are confirmed with the
 *   provider; Stripe signed events are authoritative. A provider amount or currency that differs from ours is never
 *   credited: the payment is held for a person (review_reason).
 */
import { AppError } from '@md/core';
import { Prisma, withTenant, type Db, type TenantTx } from '@md/db';
import {
  applyDelta,
  invoiceNumber,
  isOpen,
  mismatch,
  reconcileAction,
  shouldExpire,
  totals,
  tryTransition,
  type CreditKind,
  type InvoiceLine,
  type Provider,
  type Status,
  type WebhookEvent,
} from '@md/payments';
import type { GrowthConfig, Providers } from './config.js';

export interface Log {
  info(o: object, msg?: string): void;
  warn(o: object, msg?: string): void;
  error(o: object, msg?: string): void;
}

export interface BillingDeps {
  db: Db;
  sysDb: Db;
  providers: Providers;
  config: GrowthConfig;
  log: Log;
  now: () => Date;
  /** called after a payment settles (invoice PDF job, notifications) */
  onSettled?: (e: {
    tenantId: string;
    paymentId: string;
    status: Status;
    invoiceId: string | null;
  }) => Promise<void>;
}

// ───────────── Credit ledger ─────────────

export async function balances(tx: TenantTx, tenantId: string): Promise<Record<string, number>> {
  const rows = await tx.$queryRaw<{ kind: string; balance_after: number }[]>`
    SELECT DISTINCT ON (kind) kind::text AS kind, balance_after FROM ai_credits
     WHERE tenant_id = ${tenantId}::uuid ORDER BY kind, created_at DESC, id DESC`;
  return Object.fromEntries(rows.map((r) => [r.kind, Number(r.balance_after)]));
}

export interface CreditChange {
  tenantId: string;
  kind: CreditKind;
  delta: number;
  reason: string;
  workspaceId?: string | null | undefined;
  refType?: string | undefined;
  refId?: string | undefined;
  by?: string | null | undefined;
}

/** Appends one ledger line; throws InsufficientCreditsError rather than go below zero. Call inside withTenant. */
export async function changeCredits(tx: TenantTx, c: CreditChange): Promise<number> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`credits:${c.tenantId}:${c.kind}`}, 0))`;
  const last = await tx.creditLedger.findFirst({
    where: { tenantId: c.tenantId, kind: c.kind },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { balanceAfter: true },
  });
  const line = applyDelta(c.kind, last?.balanceAfter ?? 0, c.delta, c.reason);
  await tx.creditLedger.create({
    data: {
      tenantId: c.tenantId,
      workspaceId: c.workspaceId ?? null,
      kind: c.kind,
      delta: c.delta,
      balanceAfter: line.balanceAfter,
      reason: c.reason,
      refType: c.refType ?? null,
      refId: c.refId ?? null,
      createdBy: c.by ?? null,
    },
  });
  return line.balanceAfter;
}

// ───────────── Invoices ─────────────

export interface IssueInvoice {
  tenantId: string;
  workspaceId?: string | null;
  currency: string;
  lines: InvoiceLine[];
  taxRate: number;
  kind?: 'credits' | 'subscription' | 'manual';
  sandbox: boolean;
  paidAt?: Date | null;
  by?: string | null;
}

export async function issueInvoice(tx: TenantTx, cfg: GrowthConfig, now: Date, i: IssueInvoice) {
  const t = totals(i.lines, i.taxRate);
  const [{ n }] = (await tx.$queryRaw<{ n: bigint }[]>`SELECT nextval('invoice_number_seq') AS n`) as [
    { n: bigint },
  ];
  const seq = Number(n);
  const profile = await tx.billingProfile.findUnique({ where: { tenantId: i.tenantId } });
  const tenant = await tx.tenant.findUnique({ where: { id: i.tenantId }, select: { name: true } });
  return tx.invoice.create({
    data: {
      tenantId: i.tenantId,
      workspaceId: i.workspaceId ?? null,
      number: invoiceNumber(cfg.INVOICE_PREFIX, now.getUTCFullYear(), seq),
      sequence: seq,
      status: i.paidAt ? 'paid' : 'open',
      currency: i.currency,
      subtotalMinor: BigInt(t.subtotalMinor),
      taxMinor: BigInt(t.taxMinor),
      totalMinor: BigInt(t.totalMinor),
      lines: i.lines as unknown as Prisma.InputJsonValue,
      dueAt: now,
      paidAt: i.paidAt ?? null,
      kind: i.kind ?? 'credits',
      taxRate: new Prisma.Decimal(i.taxRate),
      buyer: {
        name: profile?.legalName ?? tenant?.name ?? '',
        address: profile?.address ?? null,
        email: profile?.email ?? null,
        taxId: profile?.taxId ?? null,
      },
      seller: {
        name: cfg.BILLING_SELLER_NAME,
        address: cfg.BILLING_SELLER_ADDRESS,
        email: cfg.BILLING_SELLER_EMAIL ?? null,
        taxId: cfg.BILLING_SELLER_NIU ?? null,
        tradeRegister: cfg.BILLING_SELLER_RCCM ?? null,
      },
      sandbox: i.sandbox,
      locale: profile?.locale === 'fr' ? 'fr' : 'en',
      createdBy: i.by ?? null,
    },
  });
}

// ───────────── Settlement ─────────────

/** What a checkout stores in payments.provider_data. */
export interface PackOrder {
  pack: string;
  kind: CreditKind;
  credits: number;
  lines: InvoiceLine[];
  taxRate: number;
}

export interface SettleInfo {
  externalRef?: string | null | undefined;
  failureReason?: string | null | undefined;
  source: string;
  payload?: Record<string, unknown>;
}

export interface SettleResult {
  changed: boolean;
  from: Status;
  to: Status;
  invoiceId: string | null;
}

/** Moves a payment to `to` if the state machine allows it. Call inside withTenant (one transaction). */
export async function settle(
  tx: TenantTx,
  d: Pick<BillingDeps, 'config' | 'now'>,
  paymentId: string,
  to: Status,
  info: SettleInfo,
): Promise<SettleResult> {
  // Row lock: a callback and a poll for the same payment settle one after the other.
  const locked = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM payments WHERE id = ${paymentId}::uuid FOR UPDATE`;
  if (!locked.length) throw new AppError('not_found', 'payment not found');
  const p = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
  const from = p.status as Status;
  const t = tryTransition(from, to);
  if (!t) return { changed: false, from, to: from, invoiceId: p.invoiceId };
  const now = d.now();
  let invoiceId = p.invoiceId;
  await tx.payment.update({
    where: { id: p.id },
    data: {
      status: to,
      ...(info.externalRef && !p.externalRef ? { externalRef: info.externalRef } : {}),
      ...(to === 'succeeded' ? { settledAt: now, failureReason: null } : {}),
      ...(to === 'failed' || to === 'expired'
        ? { failureReason: info.failureReason ?? p.failureReason ?? to }
        : {}),
    },
  });
  await tx.paymentEvent.create({
    data: {
      tenantId: p.tenantId,
      paymentId: p.id,
      type: info.source,
      fromStatus: from,
      toStatus: to,
      payload: (info.payload ?? {}) as Prisma.InputJsonValue,
    },
  });
  const order = p.providerData as unknown as Partial<PackOrder>;
  if (to === 'succeeded' && order.kind && order.credits) {
    const credited = await tx.creditLedger.findFirst({
      where: { tenantId: p.tenantId, refType: 'payment', refId: p.id },
    });
    if (!credited)
      await changeCredits(tx, {
        tenantId: p.tenantId,
        kind: order.kind,
        delta: order.credits,
        reason: from === 'expired' ? 'purchase_late' : 'purchase',
        refType: 'payment',
        refId: p.id,
        by: p.createdBy,
      });
    if (!invoiceId && order.lines?.length) {
      const inv = await issueInvoice(tx, d.config, now, {
        tenantId: p.tenantId,
        currency: p.currency,
        lines: order.lines,
        taxRate: order.taxRate ?? 0,
        sandbox: p.sandbox,
        paidAt: now,
        by: p.createdBy,
      });
      invoiceId = inv.id;
      await tx.payment.update({ where: { id: p.id }, data: { invoiceId } });
    }
  }
  if (to === 'refunded' && order.kind && order.credits) {
    const bal = (await balances(tx, p.tenantId))[order.kind] ?? 0;
    const take = Math.min(bal, order.credits);
    if (take > 0)
      await changeCredits(tx, {
        tenantId: p.tenantId,
        kind: order.kind,
        delta: -take,
        reason: 'refund_reversal',
        refType: 'payment',
        refId: p.id,
      });
    if (invoiceId) await tx.invoice.update({ where: { id: invoiceId }, data: { status: 'void' } });
  }
  return { changed: true, from, to, invoiceId };
}

/** Holds a payment for a person when the provider's figures do not match ours. */
async function hold(tx: TenantTx, paymentId: string, reason: string, payload: Record<string, unknown>) {
  const p = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
  if (p.reviewReason === reason) return;
  await tx.payment.update({ where: { id: paymentId }, data: { reviewReason: reason } });
  await tx.paymentEvent.create({
    data: {
      tenantId: p.tenantId,
      paymentId,
      type: 'held_for_review',
      payload: { reason, ...payload } as Prisma.InputJsonValue,
    },
  });
}

/**
 * Asks the provider for the status of one payment and settles it. Used by the "refresh" button and polling on the
 * checkout screen, by webhook processing (Campay and Fapshi callbacks are confirmed this way) and by reconciliation.
 */
export async function refreshPayment(
  d: BillingDeps,
  tenantId: string,
  paymentId: string,
  source = 'poll',
): Promise<SettleResult> {
  const p = await withTenant(d.db, tenantId, (tx) => tx.payment.findUnique({ where: { id: paymentId } }));
  if (!p) throw new AppError('not_found', 'payment not found');
  const status = p.status as Status;
  // A late callback may still turn an expired payment into a success (the payer approved after our window).
  const refreshable = isOpen(status) || (status === 'expired' && source.startsWith('callback'));
  if (!refreshable || p.reviewReason)
    return { changed: false, from: status, to: status, invoiceId: p.invoiceId };
  const adapter = d.providers.adapters[p.provider as Provider];
  if (!adapter) return { changed: false, from: status, to: status, invoiceId: p.invoiceId };
  let res;
  if (p.externalRef) res = await adapter.status(p.externalRef);
  else if (adapter.findByPaymentId) res = await adapter.findByPaymentId(p.id);
  else res = null;
  const now = d.now();
  const out = await withTenant(d.db, tenantId, async (tx) => {
    if (!res) {
      if (shouldExpire(p, 'pending', now))
        return settle(tx, d, p.id, 'expired', { source, failureReason: 'no_reference' });
      return { changed: false, from: status, to: status, invoiceId: p.invoiceId };
    }
    if (res.status === 'succeeded') {
      const bad = mismatch({ amountMinor: Number(p.amountMinor), currency: p.currency }, res);
      if (bad) {
        await hold(tx, p.id, bad, { reported: { amountMinor: res.amountMinor, currency: res.currency } });
        return { changed: false, from: status, to: status, invoiceId: p.invoiceId };
      }
    }
    let to = res.status;
    if ((to === 'pending' || to === 'initiated') && shouldExpire(p, to, now)) to = 'expired';
    if (to === 'initiated') return { changed: false, from: status, to: status, invoiceId: p.invoiceId };
    return settle(tx, d, p.id, to, {
      source,
      externalRef: res.externalRef,
      failureReason: res.failureCode ?? (to === 'expired' ? 'timeout' : null),
      payload: { providerStatus: res.status, operatorRef: res.operatorRef ?? null },
    });
  });
  if (out.changed) await d.onSettled?.({ tenantId, paymentId, status: out.to, invoiceId: out.invoiceId });
  return out;
}

/** Registered md_system use: a provider callback carries no tenant; find the payment's organisation. */
async function locate(sysDb: Db, ev: WebhookEvent) {
  const rows =
    ev.paymentId && /^[0-9a-f-]{36}$/i.test(ev.paymentId)
      ? await sysDb.$queryRaw<{ id: string; tenant_id: string }[]>`
        SELECT id, tenant_id FROM payments WHERE id = ${ev.paymentId}::uuid AND provider = ${ev.provider}::"PaymentProvider"`
      : ev.externalRef
        ? await sysDb.$queryRaw<{ id: string; tenant_id: string }[]>`
          SELECT id, tenant_id FROM payments WHERE provider = ${ev.provider}::"PaymentProvider" AND external_ref = ${ev.externalRef}`
        : [];
  return rows[0] ?? null;
}

/** Acts on one verified payment callback (stored in webhooks_in by the API). */
export async function processPaymentEvent(d: BillingDeps, ev: WebhookEvent): Promise<string> {
  const found = await locate(d.sysDb, ev);
  if (!found) {
    d.log.warn(
      { provider: ev.provider, eventId: ev.eventId, type: ev.type },
      'payment callback for an unknown payment',
    );
    return 'unknown_payment';
  }
  if (!ev.authoritative) {
    const r = await refreshPayment(d, found.tenant_id, found.id, `callback:${ev.provider}`);
    return r.changed ? `settled:${r.to}` : 'no_change';
  }
  if (!ev.status) return 'ignored';
  const out = await withTenant(d.db, found.tenant_id, async (tx) => {
    if (ev.externalRef && ev.providerPaymentRef) {
      const p = await tx.payment.findUniqueOrThrow({ where: { id: found.id } });
      const data = p.providerData as Record<string, unknown>;
      if (!data.paymentIntent)
        await tx.payment.update({
          where: { id: p.id },
          data: { providerData: { ...data, paymentIntent: ev.providerPaymentRef } },
        });
    }
    return settle(tx, d, found.id, ev.status!, {
      source: `webhook:${ev.type}`,
      externalRef: ev.externalRef,
      payload: { eventId: ev.eventId },
    });
  });
  if (out.changed)
    await d.onSettled?.({
      tenantId: found.tenant_id,
      paymentId: found.id,
      status: out.to,
      invoiceId: out.invoiceId,
    });
  return out.changed ? `settled:${out.to}` : 'no_change';
}

/**
 * Reconciliation (every 2 minutes): asks the provider about open payments whose callback is late, looks up
 * Fapshi payments that never got a reference, and expires the ones past their window. Registered md_system use for
 * the cross-organisation scan; each payment is then handled under its own tenant.
 */
export async function reconcilePayments(d: BillingDeps, limit = 100): Promise<Record<string, number>> {
  const open = await d.sysDb.$queryRaw<
    {
      id: string;
      tenant_id: string;
      provider: Provider;
      status: Status;
      external_ref: string | null;
      created_at: Date;
      updated_at: Date;
      expires_at: Date | null;
    }[]
  >`SELECT id, tenant_id, provider::text AS provider, status::text AS status, external_ref, created_at, updated_at, expires_at
      FROM payments WHERE status IN ('initiated', 'pending') AND review_reason IS NULL
     ORDER BY updated_at LIMIT ${limit}`;
  const now = d.now();
  const counts: Record<string, number> = { checked: 0, settled: 0, expired: 0, errors: 0 };
  for (const p of open) {
    const action = reconcileAction(
      {
        id: p.id,
        provider: p.provider,
        status: p.status,
        externalRef: p.external_ref,
        createdAt: p.created_at,
        updatedAt: p.updated_at,
        expiresAt: p.expires_at,
      },
      now,
    );
    try {
      if (action === 'expire') {
        const r = await withTenant(d.db, p.tenant_id, (tx) =>
          settle(tx, d, p.id, 'expired', { source: 'reconcile', failureReason: 'no_reference' }),
        );
        if (r.changed) {
          counts.expired! += 1;
          await d.onSettled?.({ tenantId: p.tenant_id, paymentId: p.id, status: 'expired', invoiceId: null });
        }
      } else if (action === 'check' || action === 'lookup') {
        counts.checked! += 1;
        const r = await refreshPayment(d, p.tenant_id, p.id, 'reconcile');
        if (r.changed) counts[r.to === 'expired' ? 'expired' : 'settled']! += 1;
      }
    } catch (err) {
      counts.errors! += 1;
      d.log.warn(
        { paymentId: p.id, provider: p.provider, err: (err as Error).message },
        'reconcile check failed',
      );
    }
  }
  return counts;
}
