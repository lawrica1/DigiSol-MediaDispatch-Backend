/**
 * SMS over Postgres, shared by the API and the worker.
 *
 * A broadcast goes to one contact list. Only contacts with a granted, unrevoked SMS consent and a valid number get a
 * message; the others get a "skipped" row with the reason, so the counts always add up. Marketing texts carry an
 * opt-out line and wait for the end of quiet hours (21:00–08:00 Africa/Douala). Credits for the whole broadcast are
 * taken when it is expanded, and given back for each message that never reached a provider.
 * A STOP (or ARRET) reply revokes SMS consent for that number in every organisation that has it, because the sender
 * is shared.
 */
import { withTenant, type Db } from '@md/db';
import { InsufficientCreditsError } from '@md/payments';
import {
  DEFAULT_QUIET,
  isQuiet,
  keywordOf,
  nextAllowed,
  sandboxDelivered,
  segments,
  SmsError,
  withOptOut,
  type DeliveryReport,
  type InboundSms,
} from '@md/sms';
import { changeCredits, type Log } from './billing.js';
import type { Providers } from './config.js';

export interface SmsDeps {
  db: Db;
  sysDb: Db;
  providers: Providers;
  log: Log;
  now: () => Date;
  /** public web origin: delivery reports come back to ${publicWebUrl}/api/webhooks/sms/... */
  publicWebUrl: string;
  smsWebhookToken?: string | undefined;
}

const E164 = /^\+\d{8,15}$/;

export function statusCallback(
  d: Pick<SmsDeps, 'publicWebUrl' | 'smsWebhookToken'>,
  provider: string,
): string | undefined {
  if (provider === 'twilio') return `${d.publicWebUrl}/api/webhooks/sms/twilio/status`;
  return d.smsWebhookToken
    ? `${d.publicWebUrl}/api/webhooks/sms/africastalking/${d.smsWebhookToken}/status`
    : undefined;
}

/** Recomputes a broadcast's counts from its messages and closes it when nothing is left to send. */
export async function refreshBroadcast(d: Pick<SmsDeps, 'db'>, tenantId: string, broadcastId: string) {
  return withTenant(d.db, tenantId, async (tx) => {
    const rows = await tx.smsMessage.groupBy({ by: ['status'], where: { broadcastId }, _count: true });
    const by = Object.fromEntries(rows.map((r) => [r.status, r._count])) as Record<string, number>;
    const total = rows.reduce((s, r) => s + r._count, 0);
    const counts = {
      total,
      eligible: total - (by.skipped ?? 0),
      skipped: by.skipped ?? 0,
      held: by.held ?? 0,
      queued: by.queued ?? 0,
      sent: (by.sent ?? 0) + (by.delivered ?? 0) + (by.undelivered ?? 0),
      delivered: by.delivered ?? 0,
      failed: (by.failed ?? 0) + (by.undelivered ?? 0),
    };
    const b = await tx.smsBroadcast.findUnique({ where: { id: broadcastId } });
    if (!b) return null;
    const open = counts.held + counts.queued > 0;
    const status =
      b.status === 'cancelled'
        ? 'cancelled'
        : open
          ? 'sending'
          : b.status === 'queued' && total === 0
            ? 'queued'
            : 'done';
    return tx.smsBroadcast.update({ where: { id: broadcastId }, data: { counts, status } });
  });
}

/**
 * Turns a queued broadcast into one row per list member. Returns the ids to send now (the rest are held for quiet
 * hours or skipped). A broadcast without enough credits fails as a whole before anything is sent.
 */
export async function expandBroadcast(d: SmsDeps, tenantId: string, broadcastId: string): Promise<string[]> {
  const now = d.now();
  const ready = await withTenant(d.db, tenantId, async (tx) => {
    const b = await tx.smsBroadcast.findUnique({ where: { id: broadcastId } });
    if (!b || b.status !== 'queued') return null;
    const members = await tx.contactListMember.findMany({
      where: { listId: b.listId, contact: { deletedAt: null } },
      select: {
        contact: {
          select: {
            id: true,
            phoneE164: true,
            locale: true,
            consents: {
              where: { channel: 'sms' },
              orderBy: { capturedAt: 'desc' },
              take: 1,
              select: { status: true, revokedAt: true },
            },
          },
        },
      },
    });
    const body = withOptOut(b.body, b.locale);
    const seg = segments(body).segments;
    const at = b.scheduledFor && b.scheduledFor > now ? b.scheduledFor : now;
    const release = nextAllowed(at, DEFAULT_QUIET);
    const hold = release.getTime() > now.getTime();
    const rows = members.map(({ contact: c }) => {
      const consent = c.consents[0];
      const reason =
        !c.phoneE164 || !E164.test(c.phoneE164)
          ? 'invalid_number'
          : !consent
            ? 'no_consent'
            : consent.status === 'revoked' || consent.revokedAt
              ? 'opted_out'
              : null;
      return {
        tenantId,
        workspaceId: b.workspaceId,
        broadcastId: b.id,
        contactId: c.id,
        toE164: c.phoneE164 ?? '',
        body,
        kind: 'marketing',
        status: reason ? 'skipped' : hold ? 'held' : 'queued',
        error: reason,
        segments: seg,
        credits: reason ? 0 : seg,
        scheduledFor: reason ? null : hold ? release : null,
        createdBy: b.createdBy,
      };
    });
    const needed = rows.reduce((s, r) => s + r.credits, 0);
    if (needed > 0) {
      try {
        await changeCredits(tx, {
          tenantId,
          workspaceId: b.workspaceId,
          kind: 'sms',
          delta: -needed,
          reason: 'sms_broadcast',
          refType: 'sms_broadcast',
          refId: b.id,
          by: b.createdBy,
        });
      } catch (e) {
        if (!(e instanceof InsufficientCreditsError)) throw e;
        await tx.smsBroadcast.update({
          where: { id: b.id },
          data: { status: 'failed', counts: { total: rows.length, needed, error: 'insufficient_credits' } },
        });
        return [];
      }
    }
    await tx.smsMessage.createMany({ data: rows });
    await tx.smsBroadcast.update({ where: { id: b.id }, data: { status: 'sending', credits: needed } });
    const queued = await tx.smsMessage.findMany({
      where: { broadcastId: b.id, status: 'queued' },
      select: { id: true },
    });
    return queued.map((m) => m.id);
  });
  if (ready === null) return [];
  await refreshBroadcast(d, tenantId, broadcastId);
  return ready;
}

async function refund(
  d: SmsDeps,
  tenantId: string,
  m: { id: string; workspaceId: string; credits: number; broadcastId: string | null },
) {
  if (m.credits <= 0) return;
  await withTenant(d.db, tenantId, (tx) =>
    changeCredits(tx, {
      tenantId,
      workspaceId: m.workspaceId,
      kind: 'sms',
      delta: m.credits,
      reason: 'refund_sms_not_sent',
      refType: 'sms_message',
      refId: m.id,
    }),
  );
}

/** Sends one queued message through the gateway (with failover). Returns the new status. */
export async function sendSmsMessage(d: SmsDeps, tenantId: string, messageId: string): Promise<string> {
  const m = await withTenant(d.db, tenantId, (tx) => tx.smsMessage.findUnique({ where: { id: messageId } }));
  if (!m || m.status !== 'queued') return m?.status ?? 'missing';
  const now = d.now();
  if (m.kind === 'marketing' && isQuiet(now, DEFAULT_QUIET)) {
    await withTenant(d.db, tenantId, (tx) =>
      tx.smsMessage.update({
        where: { id: m.id },
        data: { status: 'held', scheduledFor: nextAllowed(now, DEFAULT_QUIET) },
      }),
    );
    return 'held';
  }
  let status: string;
  try {
    const first = d.providers.smsProviders[0]?.id ?? 'twilio';
    const out = await d.providers.sms.send({
      to: m.toE164,
      body: m.body,
      messageId: m.id,
      statusCallback: statusCallback(d, first),
    });
    status = 'sent';
    await withTenant(d.db, tenantId, (tx) =>
      tx.smsMessage.update({
        where: { id: m.id },
        data: {
          status,
          provider: out.result.provider,
          providerRef: out.result.providerRef,
          attempts: out.attempts,
          sentAt: now,
          error: null,
        },
      }),
    );
    // Sandbox: no provider will call back, so the delivery report is produced here.
    if (d.providers.sandbox.sms)
      await applyDeliveryReport(d, {
        provider: out.result.provider,
        providerRef: out.result.providerRef,
        status: sandboxDelivered(m.toE164) ? 'delivered' : 'undelivered',
        ...(sandboxDelivered(m.toE164) ? {} : { errorCode: 'sandbox_unreachable' }),
      });
  } catch (e) {
    if (!(e instanceof SmsError)) throw e;
    const attempts = (e as SmsError & { attempts?: unknown[] }).attempts ?? [];
    // Ambiguous: the provider may have taken it. No retry and no refund; a person can check the delivery log.
    const ambiguous = e.kind === 'ambiguous';
    status = 'failed';
    await withTenant(d.db, tenantId, (tx) =>
      tx.smsMessage.update({
        where: { id: m.id },
        data: {
          status,
          error: ambiguous ? 'unknown_outcome' : e.code,
          attempts: attempts as object[],
          provider: ambiguous ? e.provider : null,
        },
      }),
    );
    if (!ambiguous) await refund(d, tenantId, m);
    d.log.warn({ messageId: m.id, provider: e.provider, kind: e.kind, code: e.code }, 'sms not sent');
  }
  if (m.broadcastId) await refreshBroadcast(d, tenantId, m.broadcastId);
  return status;
}

/** Registered md_system use: a delivery report names only the provider's id; find the message's organisation. */
export async function applyDeliveryReport(
  d: Pick<SmsDeps, 'db' | 'sysDb' | 'now'>,
  r: DeliveryReport,
): Promise<string> {
  const rows = await d.sysDb.$queryRaw<{ id: string; tenant_id: string; broadcast_id: string | null }[]>`
    SELECT id, tenant_id, broadcast_id FROM sms_messages WHERE provider = ${r.provider} AND provider_ref = ${r.providerRef}`;
  const m = rows[0];
  if (!m) return 'unknown_message';
  if (r.status !== 'delivered' && r.status !== 'undelivered' && r.status !== 'failed') return 'ignored';
  const status = r.status === 'failed' ? 'undelivered' : r.status;
  await withTenant(d.db, m.tenant_id, (tx) =>
    tx.smsMessage.updateMany({
      where: { id: m.id, status: { in: ['sent', 'queued'] } },
      data: {
        status,
        ...(status === 'delivered' ? { deliveredAt: d.now() } : { error: r.errorCode ?? 'undelivered' }),
      },
    }),
  );
  if (m.broadcast_id) await refreshBroadcast(d, m.tenant_id, m.broadcast_id);
  return status;
}

/**
 * Inbound text. STOP/ARRET revokes SMS consent for that number wherever it is granted (registered md_system use:
 * one shared sender serves every organisation). START is recorded in the log only: consent needs fresh evidence.
 */
export async function handleInboundSms(
  d: Pick<SmsDeps, 'sysDb' | 'log' | 'now'>,
  m: InboundSms,
): Promise<string> {
  const k = keywordOf(m.text);
  if (k !== 'opt_out') {
    d.log.info({ provider: m.provider, keyword: k ?? 'none' }, 'inbound sms');
    return k ?? 'ignored';
  }
  const n = await d.sysDb.$executeRaw`
    UPDATE consents SET status = 'revoked', revoked_at = ${d.now()}, updated_at = now(),
           evidence = evidence || jsonb_build_object('revokedBy', 'sms_keyword', 'provider', ${m.provider}::text, 'providerRef', ${m.providerRef}::text)
     WHERE channel = 'sms' AND status = 'granted' AND revoked_at IS NULL
       AND contact_id IN (SELECT id FROM contacts WHERE phone_e164 = ${m.from} AND deleted_at IS NULL)`;
  d.log.info({ provider: m.provider, revoked: n }, 'sms opt-out');
  return 'opted_out';
}

/** Registered md_system use: held messages whose quiet window has ended, across organisations. */
export async function releaseHeld(
  d: Pick<SmsDeps, 'sysDb' | 'now'>,
  limit = 500,
): Promise<{ tenantId: string; messageId: string }[]> {
  const rows = await d.sysDb.$queryRaw<{ id: string; tenant_id: string }[]>`
    UPDATE sms_messages SET status = 'queued', updated_at = now()
     WHERE id IN (SELECT id FROM sms_messages WHERE status = 'held' AND scheduled_for <= ${d.now()} ORDER BY scheduled_for LIMIT ${limit})
    RETURNING id, tenant_id`;
  return rows.map((r) => ({ tenantId: r.tenant_id, messageId: r.id }));
}
