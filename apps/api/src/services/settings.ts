/**
 * Settings (3.6): workspace preferences, integration status, signed outbound webhooks and personal access tokens.
 * Webhook secrets are sealed with the organisation's data key and shown once; delivery happens in the worker.
 */
import { AppError } from '@md/core';
import { withTenant } from '@md/db';
import { emitWebhook, newWebhookSecret, sealSecret, WEBHOOK_EVENTS, type WebhookEvent } from '@md/admin';
import { assertPublicUrl, BlockedUrlError } from '@md/growth';
import type { AppContext } from '../context.js';
import type { TenantScope } from '../http/types.js';
import { audit } from './audit.js';
import type { SecActor } from './security.js';

// ───────────────────────────── Workspace ─────────────────────────────

export async function getWorkspaceSettings(ctx: AppContext, scope: TenantScope) {
  if (!scope.workspaceId)
    throw new AppError('validation_failed', 'workspace required', { workspace: 'required' });
  const ws = await withTenant(ctx.db, scope.tenantId, (tx) =>
    tx.workspace.findFirst({
      where: { id: scope.workspaceId, deletedAt: null },
      select: {
        id: true,
        name: true,
        slug: true,
        type: true,
        timezone: true,
        locale: true,
        division: true,
        costCentre: true,
        clientName: true,
      },
    }),
  );
  if (!ws) throw new AppError('not_found');
  return ws;
}

export async function updateWorkspaceSettings(
  ctx: AppContext,
  a: SecActor,
  input: { name?: string | undefined; timezone?: string | undefined; locale?: 'en' | 'fr' | undefined },
) {
  if (!a.scope.workspaceId)
    throw new AppError('validation_failed', 'workspace required', { workspace: 'required' });
  if (input.timezone && !validTimezone(input.timezone))
    throw new AppError('validation_failed', 'tz', { timezone: 'invalid' });
  await withTenant(ctx.db, a.scope.tenantId, (tx) =>
    tx.workspace.update({ where: { id: a.scope.workspaceId }, data: input }),
  );
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.scope.tenantId,
    workspaceId: a.scope.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'workspace.settings_changed',
    entityType: 'workspace',
    entityId: a.scope.workspaceId,
    data: input,
    ...a.meta,
  });
  return getWorkspaceSettings(ctx, a.scope);
}

export function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// ───────────────────────────── Integrations ─────────────────────────────

/** What the platform is connected to, in plain terms. No secret, key or address is ever returned. */
export async function integrations(ctx: AppContext, scope: TenantScope) {
  const c = ctx.config;
  const channels = await withTenant(ctx.db, scope.tenantId, (tx) =>
    tx.channel.findMany({
      where: { deletedAt: null, ...(scope.workspaceId ? { workspaceId: scope.workspaceId } : {}) },
      select: { platform: true, health: true },
    }),
  );
  const counts = new Map<string, { platform: string; status: string; count: number }>();
  for (const ch of channels) {
    const k = `${ch.platform}:${ch.health}`;
    const c = counts.get(k) ?? { platform: ch.platform, status: ch.health, count: 0 };
    c.count++;
    counts.set(k, c);
  }
  const mode = (m: string): 'live' | 'test' => (m === 'live' ? 'live' : 'test');
  return {
    services: [
      { id: 'social', mode: mode(c.CONNECTORS_MODE), platforms: ctx.apps.available() },
      { id: 'payments', mode: mode(c.PAYMENTS_MODE) },
      { id: 'sms', mode: mode(c.SMS_MODE) },
      { id: 'ai', mode: mode(c.AI_MODE) },
      { id: 'seo', mode: mode(c.SEO_MODE) },
      { id: 'ads', mode: mode(c.ADS_MODE) },
      { id: 'email', mode: mode(c.SMTP_URL ? 'live' : 'test') },
      { id: 'bot_protection', mode: mode(c.TURNSTILE_ENABLED ? 'live' : 'test') },
    ],
    channels: [...counts.values()],
  };
}

// ───────────────────────────── Webhooks ─────────────────────────────

export const WEBHOOK_LIMIT = 20;

async function checkUrl(ctx: AppContext, url: string) {
  const u = new URL(url);
  if (ctx.config.NODE_ENV === 'production' && u.protocol !== 'https:')
    throw new AppError('validation_failed', 'url', { url: 'https_required' });
  try {
    await assertPublicUrl(url);
  } catch (e) {
    if (e instanceof BlockedUrlError) throw new AppError('validation_failed', 'url', { url: e.reason });
    throw e;
  }
}

const hookOut = (w: {
  id: string;
  url: string;
  description: string;
  events: string[];
  active: boolean;
  failingSince: Date | null;
  disabledReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}) => ({
  id: w.id,
  url: w.url,
  description: w.description,
  events: w.events,
  active: w.active,
  failingSince: w.failingSince,
  disabledReason: w.disabledReason,
  createdAt: w.createdAt,
  updatedAt: w.updatedAt,
});

export async function listWebhooks(ctx: AppContext, scope: TenantScope) {
  return withTenant(ctx.db, scope.tenantId, async (tx) => {
    const rows = await tx.webhookOut.findMany({ where: { deletedAt: null }, orderBy: { createdAt: 'asc' } });
    const since = new Date(ctx.now().getTime() - 7 * 86_400_000);
    const stats = await tx.webhookDelivery.groupBy({
      by: ['endpointId', 'status'],
      where: { createdAt: { gte: since } },
      _count: { _all: true },
    });
    return rows.map((w) => {
      const mine = stats.filter((s) => s.endpointId === w.id);
      const n = (st: string) => mine.find((s) => s.status === st)?._count._all ?? 0;
      return {
        ...hookOut(w),
        last7Days: { delivered: n('delivered'), failed: n('failed') + n('gave_up'), pending: n('pending') },
      };
    });
  });
}

export interface WebhookInput {
  url: string;
  description: string;
  events: WebhookEvent[];
}

export async function createWebhook(ctx: AppContext, a: SecActor, input: WebhookInput) {
  await checkUrl(ctx, input.url);
  const secret = newWebhookSecret();
  const row = await withTenant(ctx.db, a.scope.tenantId, async (tx) => {
    if ((await tx.webhookOut.count({ where: { deletedAt: null } })) >= WEBHOOK_LIMIT)
      throw new AppError('conflict', 'webhook limit');
    const created = await tx.webhookOut.create({
      data: {
        tenantId: a.scope.tenantId,
        url: input.url,
        description: input.description,
        events: input.events,
        secretEnc: new Uint8Array(1),
        createdBy: a.userId,
      },
    });
    const secretEnc = await sealSecret(tx, ctx.keys, a.scope.tenantId, created.id, secret);
    return tx.webhookOut.update({ where: { id: created.id }, data: { secretEnc } });
  });
  await hookAudit(ctx, a, 'webhook.created', row.id, { url: input.url, events: input.events });
  return { ...hookOut(row), secret };
}

export async function updateWebhook(
  ctx: AppContext,
  a: SecActor,
  id: string,
  input: Partial<WebhookInput> & { active?: boolean | undefined },
) {
  if (input.url) await checkUrl(ctx, input.url);
  const row = await withTenant(ctx.db, a.scope.tenantId, async (tx) => {
    const w = await tx.webhookOut.findFirst({ where: { id, deletedAt: null } });
    if (!w) throw new AppError('not_found');
    return tx.webhookOut.update({
      where: { id },
      data: {
        ...(input.url ? { url: input.url } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.events ? { events: input.events } : {}),
        ...(input.active !== undefined
          ? {
              active: input.active,
              ...(input.active
                ? { disabledReason: null, failingSince: null }
                : { disabledReason: 'switched_off' }),
            }
          : {}),
      },
    });
  });
  await hookAudit(ctx, a, 'webhook.changed', id, input);
  return hookOut(row);
}

export async function deleteWebhook(ctx: AppContext, a: SecActor, id: string) {
  const n = await withTenant(ctx.db, a.scope.tenantId, (tx) =>
    tx.webhookOut.updateMany({
      where: { id, deletedAt: null },
      data: { deletedAt: ctx.now(), active: false },
    }),
  );
  if (!n.count) throw new AppError('not_found');
  await hookAudit(ctx, a, 'webhook.deleted', id, {});
}

export async function rotateWebhookSecret(ctx: AppContext, a: SecActor, id: string) {
  const secret = newWebhookSecret();
  await withTenant(ctx.db, a.scope.tenantId, async (tx) => {
    const w = await tx.webhookOut.findFirst({ where: { id, deletedAt: null }, select: { id: true } });
    if (!w) throw new AppError('not_found');
    await tx.webhookOut.update({
      where: { id },
      data: { secretEnc: await sealSecret(tx, ctx.keys, a.scope.tenantId, id, secret) },
    });
  });
  await hookAudit(ctx, a, 'webhook.secret_rotated', id, {});
  return { secret };
}

const enqueueFor =
  (ctx: AppContext) => async (tenantId: string, deliveryId: string, delayMs: number, attempt: number) => {
    await ctx.queues.admin.add(
      'webhook',
      { task: 'webhook', tenantId, deliveryId },
      { jobId: `wh-${deliveryId}-${attempt}`, delay: delayMs },
    );
  };

/** Sends an event to the organisation's subscribed endpoints (used by API services such as approvals). */
export async function emitEvent(
  ctx: AppContext,
  tenantId: string,
  type: WebhookEvent,
  data: Record<string, unknown>,
) {
  try {
    await emitWebhook({ db: ctx.db, now: ctx.now, enqueue: enqueueFor(ctx) }, tenantId, type, data);
  } catch (err) {
    // A webhook problem never undoes or hides the action that caused it.
    ctx.log.error({ err, type }, 'webhook emit failed');
  }
}

export async function testWebhook(ctx: AppContext, a: SecActor, id: string) {
  const w = await withTenant(ctx.db, a.scope.tenantId, (tx) =>
    tx.webhookOut.findFirst({ where: { id, deletedAt: null } }),
  );
  if (!w) throw new AppError('not_found');
  if (!w.active) throw new AppError('conflict', 'endpoint is switched off');
  const [deliveryId] = await emitWebhook(
    { db: ctx.db, now: ctx.now, enqueue: enqueueFor(ctx) },
    a.scope.tenantId,
    'webhook.test',
    { message: 'Test event from DigiSol MediaDispatch', endpointId: id },
    id,
  );
  return { deliveryId: deliveryId! };
}

export async function listDeliveries(
  ctx: AppContext,
  scope: TenantScope,
  endpointId: string,
  q: { before?: string | undefined; limit: number },
) {
  return withTenant(ctx.db, scope.tenantId, async (tx) => {
    const w = await tx.webhookOut.findFirst({
      where: { id: endpointId, deletedAt: null },
      select: { id: true },
    });
    if (!w) throw new AppError('not_found');
    return tx.webhookDelivery.findMany({
      where: { endpointId, ...(q.before ? { id: { lt: q.before } } : {}) },
      orderBy: { id: 'desc' },
      take: q.limit,
      select: {
        id: true,
        messageId: true,
        eventType: true,
        status: true,
        attempts: true,
        responseStatus: true,
        responseSnippet: true,
        error: true,
        durationMs: true,
        nextAttemptAt: true,
        deliveredAt: true,
        createdAt: true,
        payload: true,
      },
    });
  });
}

/** Sends a failed or given-up message again now (a fresh round of attempts). */
export async function retryDelivery(ctx: AppContext, a: SecActor, deliveryId: string) {
  const d = await withTenant(ctx.db, a.scope.tenantId, async (tx) => {
    const d = await tx.webhookDelivery.findUnique({
      where: { id: deliveryId },
      include: { endpoint: { select: { active: true, deletedAt: true } } },
    });
    if (!d || d.endpoint.deletedAt) throw new AppError('not_found');
    if (d.status === 'delivered' || d.status === 'pending')
      throw new AppError('conflict', `delivery is ${d.status}`);
    if (!d.endpoint.active) throw new AppError('conflict', 'endpoint is switched off');
    return tx.webhookDelivery.update({
      where: { id: deliveryId },
      data: { status: 'pending', attempts: 0, nextAttemptAt: null },
    });
  });
  await enqueueFor(ctx)(a.scope.tenantId, d.id, 0, 1 + Math.floor(ctx.now().getTime() / 1000));
  await hookAudit(ctx, a, 'webhook.delivery_retried', d.endpointId, { deliveryId });
}

async function hookAudit(
  ctx: AppContext,
  a: SecActor,
  action: string,
  id: string,
  data: Record<string, unknown>,
) {
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.scope.tenantId,
    actorId: a.userId,
    actorType: a.scope.keyOnly ? 'api_key' : 'user',
    action,
    entityType: 'webhook',
    entityId: id,
    data,
    ...a.meta,
  });
}

export const EVENT_CATALOG = WEBHOOK_EVENTS;
