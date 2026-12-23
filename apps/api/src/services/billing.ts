/**
 * Billing (3.5): plan and usage, credit packs and checkout (MTN MoMo and Orange Money through Campay with Fapshi as
 * fallback; cards through Stripe Checkout when enabled), payment history, saved mobile numbers, billing profile,
 * invoices and receipts (PDF made by the worker), and the credit ledger.
 *
 * Organisation level (billing:view, billing:manage). Prices are tax-exclusive; the amount asked for is the total with
 * tax, fixed at checkout. Packs marked sample have indicative prices and can only be paid in PAYMENTS_MODE=sandbox.
 * A checkout is idempotent per Idempotency-Key: the same key returns the same payment, never a second charge.
 */
import { createHash } from 'node:crypto';
import { AppError } from '@md/core';
import { withTenant, type TenantTx } from '@md/db';
import {
  balances,
  changeCredits,
  processPaymentEvent,
  refreshPayment,
  type BillingDeps,
  type PackOrder,
} from '@md/growth';
import {
  isLow,
  maskPhone,
  normaliseCmPhone,
  operatorOf,
  ProviderError,
  sandboxComplete,
  sandboxLookup,
  totals,
  usageSummary,
  validMobileAmount,
  type CreditKind,
  type Method,
  type Provider,
} from '@md/payments';
import type { AppContext } from '../context.js';
import { audit } from './audit.js';
import { big, must, type EActor } from './engage-common.js';

const DAY = 86_400_000;

export function billingDeps(ctx: AppContext): BillingDeps {
  return {
    db: ctx.db,
    sysDb: ctx.sysDb,
    providers: ctx.growth,
    config: ctx.config,
    log: ctx.log,
    now: ctx.now,
    onSettled: async (e) => {
      if (e.invoiceId)
        await ctx.queues.growth.add(
          'growth',
          { task: 'invoice-pdf', tenantId: e.tenantId, invoiceId: e.invoiceId },
          { jobId: `inv-${e.invoiceId}` },
        );
    },
  };
}

const sandboxStore = (ctx: AppContext) => ({
  get: (k: string) => ctx.redis.get(k),
  set: (k: string, v: string, ttl: number) => ctx.redis.set(k, v, 'EX', ttl),
});

interface PackPrices {
  XAF?: number;
  USD?: number;
}

function packView(
  ctx: AppContext,
  p: { id: string; code: string; kind: string; credits: number; prices: unknown; sample: boolean },
) {
  const prices = p.prices as PackPrices;
  const rate = ctx.config.BILLING_TAX_RATE;
  const price = (cur: 'XAF' | 'USD') => {
    const unit = prices[cur];
    if (typeof unit !== 'number') return null;
    const t = totals([{ description: '', quantity: 1, unitMinor: unit }], rate);
    return { currency: cur, ...t };
  };
  return {
    id: p.id,
    code: p.code,
    kind: p.kind,
    credits: p.credits,
    sample: p.sample,
    /** a sample price can be paid only with the sandbox providers */
    purchasable: !p.sample || ctx.growth.sandbox.payments,
    taxRate: rate,
    xaf: price('XAF'),
    usd: price('USD'),
  };
}

// ───────────── Plan and usage ─────────────

export async function overview(ctx: AppContext, a: EActor) {
  must(a, 'billing:view');
  const now = ctx.now();
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const sub = await tx.subscription.findFirst({
      where: { tenantId: a.tenantId },
      include: { plan: true },
      orderBy: { createdAt: 'desc' },
    });
    const start = sub?.currentPeriodStart ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const [workspaces, channels, users, scheduled, aiUsed, bal] = await Promise.all([
      tx.workspace.count({ where: { tenantId: a.tenantId, deletedAt: null } }),
      tx.channel.count({ where: { tenantId: a.tenantId, deletedAt: null } }),
      tx.membership.groupBy({ by: ['userId'], where: { tenantId: a.tenantId } }).then((r) => r.length),
      tx.schedule.count({ where: { tenantId: a.tenantId, createdAt: { gte: monthStart } } }),
      tx.creditLedger.aggregate({
        where: { tenantId: a.tenantId, kind: 'ai', delta: { lt: 0 }, createdAt: { gte: start } },
        _sum: { delta: true },
      }),
      balances(tx, a.tenantId),
    ]);
    const limits = (sub?.plan.limits ?? {}) as Record<string, number | null>;
    const meter = (used: number, limit: number | null | undefined) => ({
      used,
      limit: limit ?? null,
      ratio: limit ? Math.min(1, used / limit) : null,
    });
    const profile = await tx.billingProfile.findUnique({ where: { tenantId: a.tenantId } });
    return {
      plan: sub
        ? {
            code: sub.plan.code,
            name: sub.plan.name,
            status: sub.status,
            interval: sub.interval,
            periodStart: sub.currentPeriodStart,
            periodEnd: sub.currentPeriodEnd,
            pricesSet: Object.values(sub.plan.prices as object).some((v) => v !== null),
          }
        : null,
      usage: {
        workspaces: meter(workspaces, limits.workspaces),
        channels: meter(channels, limits.channels),
        users: meter(users, limits.users),
        scheduledPosts: meter(scheduled, limits.scheduledPosts),
        aiCredits: meter(-(aiUsed._sum.delta ?? 0), limits.aiCredits),
      },
      balances: bal,
      lowBalance: Object.entries(bal)
        .filter(([k, v]) => isLow(v, k === 'ai' ? (limits.aiCredits ?? 0) : 0) || v === 0)
        .map(([k]) => k),
      lowBalanceAlerts: profile?.lowBalanceAlerts ?? true,
      methods: ctx.growth.payments.available(),
      mode: {
        payments: ctx.growth.sandbox.payments ? 'sandbox' : 'live',
        taxRate: ctx.config.BILLING_TAX_RATE,
      },
    };
  });
}

export async function listPacks(ctx: AppContext, a: EActor) {
  must(a, 'billing:view');
  const packs = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.creditPack.findMany({ where: { active: true }, orderBy: { sort: 'asc' } }),
  );
  return packs.map((p) => packView(ctx, p));
}

// ───────────── Checkout ─────────────

export interface CheckoutInput {
  packCode: string;
  method: Method;
  phone?: string | undefined;
  savedMethodId?: string | undefined;
  locale?: 'en' | 'fr' | undefined;
}

function paymentView(p: {
  id: string;
  provider: string;
  method: string;
  status: string;
  amountMinor: bigint;
  currency: string;
  payerPhone: string | null;
  checkoutUrl: string | null;
  failureReason: string | null;
  reviewReason: string | null;
  expiresAt: Date | null;
  settledAt: Date | null;
  createdAt: Date;
  invoiceId: string | null;
  sandbox: boolean;
  providerData: unknown;
  externalRef: string | null;
}) {
  const d = (p.providerData ?? {}) as Partial<PackOrder> & {
    ussdCode?: string;
    operator?: string;
    ambiguous?: boolean;
  };
  return {
    id: p.id,
    provider: p.provider,
    method: p.method,
    status: p.status,
    amountMinor: big(p.amountMinor),
    currency: p.currency,
    payerPhone: p.payerPhone ? maskPhone(p.payerPhone) : null,
    checkoutUrl: p.status === 'pending' || p.status === 'initiated' ? p.checkoutUrl : null,
    ussdCode: d.ussdCode ?? null,
    operator: d.operator ?? null,
    failureReason: p.failureReason,
    reviewReason: p.reviewReason,
    expiresAt: p.expiresAt,
    settledAt: p.settledAt,
    createdAt: p.createdAt,
    invoiceId: p.invoiceId,
    sandbox: p.sandbox,
    pack: d.pack ?? null,
    kind: d.kind ?? null,
    credits: d.credits ?? null,
    reference: p.externalRef,
  };
}

export async function checkout(ctx: AppContext, a: EActor, key: string, input: CheckoutInput) {
  must(a, 'billing:manage');
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(key))
    throw new AppError('validation_failed', 'idempotency key', { idempotencyKey: 'invalid' });
  // The key is scoped to the organisation, so two organisations can never collide.
  const idem = createHash('sha256').update(`${a.tenantId}:${key}`).digest('hex');
  const existing = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.payment.findUnique({ where: { idempotencyKey: idem } }),
  );
  if (existing) return paymentView(existing);

  const pack = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.creditPack.findUnique({ where: { code: input.packCode } }),
  );
  if (!pack || !pack.active) throw new AppError('not_found', 'pack not found');
  const view = packView(ctx, pack);
  if (!view.purchasable)
    throw new AppError('conflict', 'sample price, not on sale', { pack: 'sample_price' });
  const card = input.method === 'card';
  const price = card ? (view.usd ?? view.xaf) : view.xaf;
  if (!price) throw new AppError('validation_failed', 'no price', { method: 'unavailable' });
  if (!ctx.growth.payments.plan(input.method).length)
    throw new AppError('validation_failed', 'method unavailable', { method: 'unavailable' });

  let phone: string | undefined;
  if (!card) {
    if (input.savedMethodId) {
      const saved = await withTenant(ctx.db, a.tenantId, (tx) =>
        tx.savedPaymentMethod.findUnique({ where: { id: input.savedMethodId! } }),
      );
      if (!saved) throw new AppError('not_found', 'saved number not found');
      phone = saved.phoneE164;
    } else phone = normaliseCmPhone(input.phone ?? '') ?? undefined;
    if (!phone) throw new AppError('validation_failed', 'phone', { phone: 'invalid' });
    const op = operatorOf(phone);
    if (op && op !== input.method)
      throw new AppError('validation_failed', 'operator mismatch', { phone: 'operator_mismatch' });
    if (!validMobileAmount(price.totalMinor, price.currency))
      throw new AppError('validation_failed', 'amount', { amount: 'invalid' });
  }
  const order: PackOrder = {
    pack: pack.code,
    kind: pack.kind as CreditKind,
    credits: pack.credits,
    lines: [
      {
        description: `${pack.credits} ${pack.kind.toUpperCase()} credits (${pack.code})`,
        quantity: 1,
        unitMinor: price.subtotalMinor,
      },
    ],
    taxRate: ctx.config.BILLING_TAX_RATE,
  };
  const provider: Provider = ctx.growth.payments.plan(input.method)[0]!;
  let created;
  try {
    created = await withTenant(ctx.db, a.tenantId, (tx) =>
      tx.payment.create({
        data: {
          tenantId: a.tenantId,
          provider,
          method: input.method,
          status: 'initiated',
          amountMinor: BigInt(price.totalMinor),
          currency: price.currency,
          idempotencyKey: idem,
          payerPhone: phone ?? null,
          providerData: order as object,
          sandbox: ctx.growth.sandbox.payments,
          createdBy: a.userId,
        },
      }),
    );
  } catch (e) {
    // Two clicks with the same key at once: the unique key keeps one payment; return it.
    const again = await withTenant(ctx.db, a.tenantId, (tx) =>
      tx.payment.findUnique({ where: { idempotencyKey: idem } }),
    );
    if (again) return paymentView(again);
    throw e;
  }
  const loc = input.locale ?? 'en';
  const base = ctx.config.PUBLIC_WEB_URL;
  try {
    const out = await ctx.growth.payments.create({
      paymentId: created.id,
      amountMinor: price.totalMinor,
      currency: price.currency,
      method: input.method,
      phone,
      description: `DigiSol MediaDispatch ${pack.credits} ${pack.kind} credits`,
      returnUrl: `${base}/${loc}/billing/payment-history?payment=${created.id}`,
      cancelUrl: `${base}/${loc}/billing/plan-usage?cancelled=${created.id}`,
      idempotencyKey: idem,
    });
    const updated = await withTenant(ctx.db, a.tenantId, (tx) =>
      tx.payment.update({
        where: { id: created.id },
        data: {
          provider: out.provider,
          status: out.result.status === 'initiated' ? 'pending' : out.result.status,
          externalRef: out.result.externalRef,
          checkoutUrl: out.result.checkoutUrl ?? null,
          expiresAt:
            out.result.expiresAt ??
            new Date(ctx.now().getTime() + (out.result.checkoutUrl ? DAY : 10 * 60_000)),
          attempts: out.attempts as object[],
          providerData: {
            ...order,
            ussdCode: out.result.ussdCode ?? null,
            operator: out.result.operator ?? null,
            ambiguous: out.ambiguous,
          } as object,
        },
      }),
    );
    await withTenant(ctx.db, a.tenantId, (tx) =>
      tx.paymentEvent.create({
        data: {
          tenantId: a.tenantId,
          paymentId: created.id,
          type: 'created',
          fromStatus: 'initiated',
          toStatus: updated.status,
          payload: { attempts: out.attempts } as object,
        },
      }),
    );
    await audit(ctx.sysDb, ctx.log, {
      tenantId: a.tenantId,
      actorId: a.userId,
      actorType: 'user',
      action: 'billing.checkout',
      entityType: 'payment',
      entityId: created.id,
      ...a.meta,
      data: { pack: pack.code, method: input.method, provider: out.provider, sandbox: created.sandbox },
    });
    return paymentView(updated);
  } catch (e) {
    if (!(e instanceof ProviderError)) throw e;
    const attempts = (e as ProviderError & { attempts?: unknown[] }).attempts ?? [];
    const failed = await withTenant(ctx.db, a.tenantId, (tx) =>
      tx.payment.update({
        where: { id: created.id },
        data: { status: 'failed', failureReason: e.code, attempts: attempts as object[] },
      }),
    );
    await withTenant(ctx.db, a.tenantId, (tx) =>
      tx.paymentEvent.create({
        data: {
          tenantId: a.tenantId,
          paymentId: created.id,
          type: 'create_failed',
          fromStatus: 'initiated',
          toStatus: 'failed',
          payload: { kind: e.kind, code: e.code },
        },
      }),
    );
    ctx.log.warn(
      { paymentId: created.id, provider: e.provider, kind: e.kind, code: e.code },
      'checkout failed',
    );
    return paymentView(failed);
  }
}

export async function getPayment(ctx: AppContext, a: EActor, id: string, refresh = false) {
  must(a, 'billing:view');
  if (refresh) {
    try {
      await refreshPayment(billingDeps(ctx), a.tenantId, id, 'poll');
    } catch (e) {
      if (e instanceof AppError) throw e;
      // The provider did not answer: show what we know; reconciliation tries again.
      ctx.log.warn({ paymentId: id, err: (e as Error).message }, 'payment refresh failed');
    }
  }
  const p = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.payment.findUnique({ where: { id }, include: { events: { orderBy: { createdAt: 'asc' } } } }),
  );
  if (!p) throw new AppError('not_found', 'payment not found');
  return {
    ...paymentView(p),
    events: p.events.map((e) => ({ type: e.type, from: e.fromStatus, to: e.toStatus, at: e.createdAt })),
  };
}

export async function listPayments(ctx: AppContext, a: EActor, q: { status?: string | undefined }) {
  must(a, 'billing:view');
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.payment.findMany({
      where: { tenantId: a.tenantId, ...(q.status ? { status: q.status as never } : {}) },
      orderBy: { createdAt: 'desc' },
      take: 200,
    }),
  );
  return rows.map(paymentView);
}

// ───────────── Sandbox checkout page ─────────────

function sandboxOnly(ctx: AppContext) {
  if (!ctx.growth.sandbox.payments) throw new AppError('not_found', 'sandbox only');
}

export async function sandboxRecord(ctx: AppContext, a: EActor, ref: string) {
  must(a, 'billing:manage');
  sandboxOnly(ctx);
  const r = await sandboxLookup(sandboxStore(ctx), ref);
  if (!r) throw new AppError('not_found', 'no such sandbox payment');
  const p = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.payment.findUnique({ where: { id: r.paymentId } }),
  );
  if (!p) throw new AppError('not_found', 'no such sandbox payment');
  return {
    provider: r.provider,
    ref: r.ref,
    paymentId: r.paymentId,
    amountMinor: r.amount,
    currency: r.currency,
    status: r.status,
    description: r.description,
    expiresAt: new Date(r.expiresAt),
  };
}

/** The tester pays or declines. Stripe completes through the real signed-webhook path; the others by status check. */
export async function sandboxPay(ctx: AppContext, a: EActor, ref: string, pay: boolean) {
  const rec = await sandboxRecord(ctx, a, ref);
  const out = await sandboxComplete(sandboxStore(ctx), ref, pay);
  if (!out) throw new AppError('not_found', 'no such sandbox payment');
  const deps = billingDeps(ctx);
  if (out.stripeWebhook) {
    const ev = await ctx.growth.adapters.stripe!.parseWebhook({
      headers: { 'stripe-signature': out.stripeWebhook.signature },
      query: {},
      rawBody: out.stripeWebhook.body,
    });
    await processPaymentEvent(deps, ev);
  } else await refreshPayment(deps, a.tenantId, rec.paymentId, `callback:${rec.provider}`);
  return getPayment(ctx, a, rec.paymentId);
}

// ───────────── Saved numbers and profile ─────────────

export async function listMethods(ctx: AppContext, a: EActor) {
  must(a, 'billing:view');
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.savedPaymentMethod.findMany({ where: { tenantId: a.tenantId }, orderBy: { createdAt: 'asc' } }),
  );
  return {
    saved: rows.map((m) => ({
      id: m.id,
      method: m.method,
      label: m.label,
      phone: maskPhone(m.phoneE164),
      isDefault: m.isDefault,
    })),
    available: ctx.growth.payments.available(),
    cardsVia: ctx.growth.payments.plan('card').length ? 'stripe_checkout' : null,
  };
}

export async function addMethod(
  ctx: AppContext,
  a: EActor,
  b: { label: string; phone: string; isDefault?: boolean | undefined },
) {
  must(a, 'billing:manage');
  const phone = normaliseCmPhone(b.phone);
  const method = phone ? operatorOf(phone) : null;
  if (!phone || !method) throw new AppError('validation_failed', 'phone', { phone: 'invalid' });
  const row = await withTenant(ctx.db, a.tenantId, async (tx) => {
    if (await tx.savedPaymentMethod.findFirst({ where: { tenantId: a.tenantId, phoneE164: phone } }))
      throw new AppError('conflict', 'number already saved', { phone: 'duplicate' });
    const first = (await tx.savedPaymentMethod.count({ where: { tenantId: a.tenantId } })) === 0;
    if (b.isDefault && !first)
      await tx.savedPaymentMethod.updateMany({ where: { tenantId: a.tenantId }, data: { isDefault: false } });
    return tx.savedPaymentMethod.create({
      data: {
        tenantId: a.tenantId,
        method,
        label: b.label,
        phoneE164: phone,
        isDefault: first || !!b.isDefault,
        createdBy: a.userId,
      },
    });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    actorId: a.userId,
    actorType: 'user',
    action: 'billing.method_added',
    entityType: 'payment_method',
    entityId: row.id,
    ...a.meta,
    data: { method },
  });
  return { id: row.id };
}

export async function setDefaultMethod(ctx: AppContext, a: EActor, id: string) {
  must(a, 'billing:manage');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    if (!(await tx.savedPaymentMethod.findUnique({ where: { id } })))
      throw new AppError('not_found', 'saved number not found');
    await tx.savedPaymentMethod.updateMany({ where: { tenantId: a.tenantId }, data: { isDefault: false } });
    await tx.savedPaymentMethod.update({ where: { id }, data: { isDefault: true } });
  });
}

export async function removeMethod(ctx: AppContext, a: EActor, id: string) {
  must(a, 'billing:manage');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const m = await tx.savedPaymentMethod.findUnique({ where: { id } });
    if (!m) throw new AppError('not_found', 'saved number not found');
    await tx.savedPaymentMethod.delete({ where: { id } });
    if (m.isDefault) {
      const next = await tx.savedPaymentMethod.findFirst({
        where: { tenantId: a.tenantId },
        orderBy: { createdAt: 'asc' },
      });
      if (next) await tx.savedPaymentMethod.update({ where: { id: next.id }, data: { isDefault: true } });
    }
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    actorId: a.userId,
    actorType: 'user',
    action: 'billing.method_removed',
    entityType: 'payment_method',
    entityId: id,
    ...a.meta,
  });
}

export async function getProfile(ctx: AppContext, a: EActor) {
  must(a, 'billing:view');
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const p = await tx.billingProfile.findUnique({ where: { tenantId: a.tenantId } });
    const t = await tx.tenant.findUnique({ where: { id: a.tenantId }, select: { name: true } });
    return {
      legalName: p?.legalName ?? t?.name ?? '',
      address: p?.address ?? '',
      email: p?.email ?? '',
      taxId: p?.taxId ?? '',
      locale: p?.locale ?? 'en',
      lowBalanceAlerts: p?.lowBalanceAlerts ?? true,
    };
  });
}

export async function putProfile(
  ctx: AppContext,
  a: EActor,
  b: {
    legalName: string;
    address?: string | undefined;
    email?: string | undefined;
    taxId?: string | undefined;
    locale: 'en' | 'fr';
    lowBalanceAlerts: boolean;
  },
) {
  must(a, 'billing:manage');
  const data = {
    legalName: b.legalName,
    address: b.address || null,
    email: b.email || null,
    taxId: b.taxId || null,
    locale: b.locale,
    lowBalanceAlerts: b.lowBalanceAlerts,
    updatedBy: a.userId,
  };
  await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.billingProfile.upsert({
      where: { tenantId: a.tenantId },
      update: data,
      create: { tenantId: a.tenantId, ...data },
    }),
  );
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    actorId: a.userId,
    actorType: 'user',
    action: 'billing.profile_updated',
    entityType: 'billing_profile',
    entityId: a.tenantId,
    ...a.meta,
  });
  return getProfile(ctx, a);
}

// ───────────── Invoices ─────────────

function invoiceView(i: {
  id: string;
  number: string;
  status: string;
  currency: string;
  subtotalMinor: bigint;
  taxMinor: bigint;
  totalMinor: bigint;
  createdAt: Date;
  paidAt: Date | null;
  pdfKey: string | null;
  sandbox: boolean;
  kind: string;
  lines: unknown;
}) {
  return {
    id: i.id,
    number: i.number,
    status: i.status,
    kind: i.kind,
    currency: i.currency,
    subtotalMinor: big(i.subtotalMinor),
    taxMinor: big(i.taxMinor),
    totalMinor: big(i.totalMinor),
    issuedAt: i.createdAt,
    paidAt: i.paidAt,
    pdfReady: !!i.pdfKey,
    sandbox: i.sandbox,
    lines: i.lines,
  };
}

export async function listInvoices(ctx: AppContext, a: EActor) {
  must(a, 'billing:view');
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.invoice.findMany({ where: { tenantId: a.tenantId }, orderBy: { createdAt: 'desc' }, take: 200 }),
  );
  return rows.map(invoiceView);
}

/** A 5-minute download link for the PDF; asks the worker to make it if it does not exist yet. */
export async function invoicePdf(ctx: AppContext, a: EActor, id: string) {
  must(a, 'billing:view');
  const inv = await withTenant(ctx.db, a.tenantId, (tx) => tx.invoice.findUnique({ where: { id } }));
  if (!inv) throw new AppError('not_found', 'invoice not found');
  if (!inv.pdfKey) {
    await ctx.queues.growth.add(
      'growth',
      { task: 'invoice-pdf', tenantId: a.tenantId, invoiceId: id },
      { jobId: `inv-${id}` },
    );
    return { ready: false, url: null };
  }
  const url = await ctx.storage.presignGet(inv.pdfKey, { expiresS: 300, filename: `${inv.number}.pdf` });
  return { ready: true, url };
}

// ───────────── Credits ─────────────

export async function credits(ctx: AppContext, a: EActor, q: { kind?: CreditKind | undefined }) {
  must(a, 'billing:view');
  return withTenant(ctx.db, a.tenantId, async (tx: TenantTx) => {
    const bal = await balances(tx, a.tenantId);
    const lines = await tx.creditLedger.findMany({
      where: { tenantId: a.tenantId, ...(q.kind ? { kind: q.kind } : {}) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 300,
    });
    const kinds = [...new Set([...Object.keys(bal), ...lines.map((l) => l.kind)])].sort();
    const summary = Object.fromEntries(
      kinds.map((k) => [k, { ...usageSummary(lines.filter((l) => l.kind === k)), balance: bal[k] ?? 0 }]),
    );
    return {
      balances: bal,
      summary,
      lines: lines.map((l) => ({
        id: l.id,
        kind: l.kind,
        delta: l.delta,
        balanceAfter: l.balanceAfter,
        reason: l.reason,
        refType: l.refType,
        at: l.createdAt,
      })),
    };
  });
}

/** Debit for a metered action (AI, SMS, SEO data). Throws conflict "insufficient_credits" when the balance is short. */
export async function spend(
  ctx: AppContext,
  a: EActor,
  kind: CreditKind,
  n: number,
  reason: string,
  ref?: { type: string; id: string },
) {
  if (n <= 0) return null;
  try {
    return await withTenant(ctx.db, a.tenantId, (tx) =>
      changeCredits(tx, {
        tenantId: a.tenantId,
        workspaceId: a.workspaceId,
        kind,
        delta: -n,
        reason,
        refType: ref?.type,
        refId: ref?.id,
        by: a.userId,
      }),
    );
  } catch (e) {
    if ((e as Error).name === 'InsufficientCreditsError')
      throw new AppError('conflict', 'insufficient_credits', { credits: 'insufficient' });
    throw e;
  }
}
