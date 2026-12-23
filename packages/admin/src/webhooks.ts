/**
 * Outbound webhooks: events become one delivery row per subscribed endpoint, and the worker sends each one
 * signed (Standard Webhooks v1) through a fetch that refuses private network addresses and never follows
 * redirects. Failures retry on the Standard Webhooks schedule; a message that fails every attempt gives up and
 * switches the endpoint off, so a dead receiver stops costing work. The request body is stored once and sent
 * byte-for-byte on every attempt, so receivers can deduplicate on webhook-id.
 */
import { newId } from '@md/core';
import { open, pack, seal, unpack, type KeyRing } from '@md/core/crypto';
import { withTenant, type Db, type TenantTx } from '@md/db';
import { dataKey } from '@md/publishing';
import { nextDelay, webhookHeaders, type WebhookEvent } from './signing.js';

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ status: number; text(): Promise<string> }>;

export interface WebhookDeps {
  db: Db;
  keys: KeyRing;
  fetch: FetchLike;
  now: () => Date;
  /** queues one delivery attempt, optionally after a delay */
  enqueue: (tenantId: string, deliveryId: string, delayMs: number, attempt: number) => Promise<void>;
  log: { warn(o: object, m: string): void };
}

const aad = (endpointId: string) => `webhook:${endpointId}`;
export const TIMEOUT_MS = 10_000;
const SNIPPET = 500;

export async function sealSecret(
  tx: TenantTx,
  keys: KeyRing,
  tenantId: string,
  endpointId: string,
  secret: string,
) {
  const { key } = await dataKey(tx, keys, tenantId);
  return pack(seal(key, Buffer.from(secret, 'utf8'), aad(endpointId)));
}

export async function openSecret(
  tx: TenantTx,
  keys: KeyRing,
  tenantId: string,
  endpointId: string,
  enc: Uint8Array,
) {
  const { key } = await dataKey(tx, keys, tenantId);
  return open(key, unpack(enc), aad(endpointId)).toString('utf8');
}

/** The body every attempt sends for one message. */
export function messageBody(type: WebhookEvent, data: Record<string, unknown>, at: Date) {
  return { type, timestamp: at.toISOString(), data };
}

/**
 * Records one message for every active endpoint subscribed to `type` and queues the first attempt. `only`
 * narrows it to one endpoint (the "send test event" button). Returns the delivery ids.
 */
export async function emitWebhook(
  d: Pick<WebhookDeps, 'db' | 'now' | 'enqueue'>,
  tenantId: string,
  type: WebhookEvent,
  data: Record<string, unknown>,
  only?: string,
): Promise<string[]> {
  const created = await withTenant(d.db, tenantId, async (tx) => {
    const endpoints = await tx.webhookOut.findMany({
      where: {
        active: true,
        deletedAt: null,
        ...(only ? { id: only } : { events: { has: type } }),
      },
      select: { id: true },
    });
    const messageId = `msg_${newId()}`;
    const payload = messageBody(type, data, d.now()) as object;
    const ids: string[] = [];
    for (const e of endpoints) {
      const row = await tx.webhookDelivery.create({
        data: { tenantId, endpointId: e.id, messageId, eventType: type, payload },
        select: { id: true },
      });
      ids.push(row.id);
    }
    return ids;
  });
  for (const id of created) await d.enqueue(tenantId, id, 0, 1);
  return created;
}

/** Keeps a receiver's reply printable in the delivery log: control characters are removed on purpose. */
const clean = (s: string) =>
  // eslint-disable-next-line no-control-regex
  s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, SNIPPET);

export type DeliveryOutcome = 'delivered' | 'retry' | 'gave_up' | 'skipped';

/** Makes one attempt for one delivery and records the result. */
export async function deliverWebhook(
  d: WebhookDeps,
  tenantId: string,
  deliveryId: string,
): Promise<DeliveryOutcome> {
  const job = await withTenant(d.db, tenantId, async (tx) => {
    const del = await tx.webhookDelivery.findUnique({
      where: { id: deliveryId },
      include: { endpoint: true },
    });
    if (!del || del.status === 'delivered' || del.status === 'gave_up') return null;
    if (!del.endpoint.active || del.endpoint.deletedAt) {
      await tx.webhookDelivery.update({
        where: { id: del.id },
        data: { status: 'gave_up', error: 'endpoint_off', nextAttemptAt: null },
      });
      return null;
    }
    const secret = await openSecret(tx, d.keys, tenantId, del.endpointId, del.endpoint.secretEnc);
    return { del, secret };
  });
  if (!job) return 'skipped';
  const { del, secret } = job;
  const body = JSON.stringify(del.payload);
  const started = Date.now();
  let status: number | null = null;
  let snippet: string | null = null;
  let error: string | null = null;
  try {
    const res = await d.fetch(del.endpoint.url, {
      method: 'POST',
      headers: {
        ...webhookHeaders(secret, del.messageId, Math.floor(d.now().getTime() / 1000), body),
        'user-agent': 'DigiSol-MediaDispatch-Webhooks/1',
      },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = res.status;
    snippet = clean(await res.text().catch(() => ''));
  } catch (e) {
    const err = e as { name?: string; cause?: { code?: string; blocked?: string } };
    error = err.cause?.blocked
      ? `refused_${err.cause.blocked}`
      : err.name === 'TimeoutError' || err.name === 'AbortError'
        ? 'timeout'
        : (err.cause?.code ?? 'network_error');
  }
  const durationMs = Date.now() - started;
  const ok = status !== null && status >= 200 && status < 300;
  const attempts = del.attempts + 1;
  const now = d.now();
  const delay = ok ? null : nextDelay(attempts);
  const outcome: DeliveryOutcome = ok ? 'delivered' : delay === null ? 'gave_up' : 'retry';
  await withTenant(d.db, tenantId, async (tx) => {
    await tx.webhookDelivery.update({
      where: { id: del.id },
      data: {
        attempts,
        responseStatus: status,
        responseSnippet: snippet,
        error: ok ? null : (error ?? `http_${status}`),
        durationMs,
        status: ok ? 'delivered' : outcome === 'gave_up' ? 'gave_up' : 'failed',
        deliveredAt: ok ? now : null,
        nextAttemptAt: delay === null ? null : new Date(now.getTime() + delay),
      },
    });
    if (ok) {
      if (del.endpoint.failingSince)
        await tx.webhookOut.update({ where: { id: del.endpointId }, data: { failingSince: null } });
    } else if (outcome === 'gave_up') {
      await tx.webhookOut.update({
        where: { id: del.endpointId },
        data: { active: false, disabledReason: 'gave_up', failingSince: del.endpoint.failingSince ?? now },
      });
    } else if (!del.endpoint.failingSince) {
      await tx.webhookOut.update({ where: { id: del.endpointId }, data: { failingSince: now } });
    }
  });
  if (outcome === 'retry') await d.enqueue(tenantId, del.id, delay!, attempts + 1);
  if (!ok) d.log.warn({ deliveryId: del.id, attempts, status, error }, 'webhook attempt failed');
  return outcome;
}
