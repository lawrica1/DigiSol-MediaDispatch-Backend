/**
 * Super Admin (3.6): organisations, plans and pricing, platform app credentials, feature flags, system health
 * and support tickets. Every call here runs through md_system (registered in SYSTEM-ROLE-USES.md) behind the
 * admin guard (hardware key + DigiSol network), and every change is audited with actor type super_admin.
 */
import { AppError } from '@md/core';
import { withTenant } from '@md/db';
import {
  credentialContext,
  credentialSpec,
  FLAG_KEY_RE,
  flagsFor,
  last4,
  PLATFORM_CREDENTIALS,
} from '@md/admin';
import type { AppContext } from '../context.js';
import type { RequestMeta } from './auth.js';
import { issueSession } from './auth.js';
import { audit } from './audit.js';
import { forgetTenantStatus } from '../http/middleware/admin.js';

export interface AdminActor {
  userId: string;
  meta: RequestMeta;
}

const log = (
  ctx: AppContext,
  a: AdminActor,
  action: string,
  entityType: string,
  entityId: string,
  data: Record<string, unknown> = {},
  tenantId?: string,
) =>
  audit(ctx.sysDb, ctx.log, {
    tenantId: tenantId ?? null,
    actorId: a.userId,
    actorType: 'super_admin',
    action,
    entityType,
    entityId,
    data,
    ...a.meta,
  });

// ───────────────────────────── Organisations ─────────────────────────────

export async function listTenants(
  ctx: AppContext,
  q: { q?: string | undefined; status?: string | undefined },
) {
  const rows = await ctx.sysDb.tenant.findMany({
    where: {
      ...(q.q
        ? {
            OR: [{ name: { contains: q.q, mode: 'insensitive' } }, { slug: { contains: q.q.toLowerCase() } }],
          }
        : {}),
      ...(q.status ? { status: q.status as 'active' } : {}),
    },
    orderBy: { createdAt: 'asc' },
    take: 200,
    select: {
      id: true,
      name: true,
      slug: true,
      status: true,
      country: true,
      isPlatformOwner: true,
      createdAt: true,
      deletedAt: true,
      _count: { select: { memberships: true, workspaces: true } },
      subscriptions: {
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { status: true, plan: { select: { code: true, name: true } } },
      },
    },
  });
  return rows.map((t) => ({
    id: t.id,
    name: t.name,
    slug: t.slug,
    status: t.status,
    country: t.country,
    isPlatformOwner: t.isPlatformOwner,
    createdAt: t.createdAt,
    closedAt: t.deletedAt,
    members: t._count.memberships,
    workspaces: t._count.workspaces,
    plan: t.subscriptions[0]?.plan.name ?? null,
    subscription: t.subscriptions[0]?.status ?? null,
  }));
}

export async function setTenantStatus(
  ctx: AppContext,
  a: AdminActor,
  id: string,
  status: 'active' | 'suspended' | 'read_only',
  reason: string,
) {
  const t = await ctx.sysDb.tenant.findUnique({ where: { id } });
  if (!t || t.deletedAt) throw new AppError('not_found');
  if (t.isPlatformOwner && status !== 'active')
    throw new AppError('conflict', 'the platform owner cannot be suspended');
  await ctx.sysDb.tenant.update({ where: { id }, data: { status } });
  forgetTenantStatus(id);
  await log(ctx, a, 'tenant.status_changed', 'tenant', id, { from: t.status, to: status, reason }, id);
}

export const IMPERSONATION_MAX_MIN = 30;

/** Opens a read-only, time-boxed session in an organisation. The caller's own session is left as it was. */
export async function startImpersonation(
  ctx: AppContext,
  a: AdminActor,
  tenantId: string,
  reason: string,
  minutes: number,
) {
  const t = await ctx.sysDb.tenant.findUnique({ where: { id: tenantId } });
  if (!t || t.deletedAt) throw new AppError('not_found');
  const now = ctx.now();
  const expiresAt = new Date(now.getTime() + Math.min(minutes, IMPERSONATION_MAX_MIN) * 60_000);
  const imp = await ctx.sysDb.impersonation.create({
    data: { tenantId, adminUserId: a.userId, reason, startedAt: now, expiresAt },
  });
  const user = await ctx.sysDb.user.findUniqueOrThrow({ where: { id: a.userId } });
  const s = await issueSession(ctx, user, a.meta, {
    tenantId,
    mfaVerified: true,
    mfaMethod: 'webauthn',
    impersonationId: imp.id,
    expiresAt,
  });
  await ctx.sysDb.impersonation.update({ where: { id: imp.id }, data: { sessionId: s.sessionId } });
  await log(
    ctx,
    a,
    'impersonation.started',
    'impersonation',
    imp.id,
    { reason, minutes, tenant: t.name },
    tenantId,
  );
  return { session: s, impersonation: { id: imp.id, tenantId, tenantName: t.name, expiresAt } };
}

export async function endImpersonation(
  ctx: AppContext,
  a: AdminActor,
  impersonationId: string,
  sessionId: string,
) {
  const imp = await ctx.sysDb.impersonation.findUnique({ where: { id: impersonationId } });
  if (!imp || imp.adminUserId !== a.userId) throw new AppError('not_found');
  const now = ctx.now();
  await ctx.sysDb.impersonation.update({ where: { id: imp.id }, data: { endedAt: imp.endedAt ?? now } });
  const s = await ctx.sysDb.session.findUnique({ where: { id: sessionId }, select: { familyId: true } });
  if (s)
    await ctx.sysDb.session.updateMany({
      where: { familyId: s.familyId, revokedAt: null },
      data: { revokedAt: now },
    });
  await log(ctx, a, 'impersonation.ended', 'impersonation', imp.id, {}, imp.tenantId);
}

export async function listImpersonations(ctx: AppContext, tenantId?: string) {
  const rows = await ctx.sysDb.impersonation.findMany({
    where: tenantId ? { tenantId } : {},
    orderBy: { startedAt: 'desc' },
    take: 100,
  });
  const users = await ctx.sysDb.user.findMany({
    where: { id: { in: [...new Set(rows.map((r) => r.adminUserId))] } },
    select: { id: true, name: true },
  });
  const names = new Map(users.map((u) => [u.id, u.name]));
  return rows.map((r) => ({ ...r, adminName: names.get(r.adminUserId) ?? null }));
}

// ───────────────────────────── Plans and pricing ─────────────────────────────

const Money = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

export async function listPricing(ctx: AppContext) {
  const [plans, packs] = await Promise.all([
    ctx.sysDb.plan.findMany({ orderBy: { createdAt: 'asc' } }),
    ctx.sysDb.creditPack.findMany({ orderBy: { sort: 'asc' } }),
  ]);
  return { plans, packs };
}

/** Prices are whole XAF and USD cents; null means "not on sale in that currency". */
export async function updatePlan(
  ctx: AppContext,
  a: AdminActor,
  code: string,
  input: {
    name?: string | undefined;
    active?: boolean | undefined;
    prices?: { XAF: number | null; USD: number | null } | undefined;
  },
) {
  const p = await ctx.sysDb.plan.findUnique({ where: { code } });
  if (!p) throw new AppError('not_found');
  const prices = input.prices
    ? { ...(p.prices as object), XAF: Money(input.prices.XAF), USD: Money(input.prices.USD) }
    : undefined;
  const row = await ctx.sysDb.plan.update({
    where: { code },
    data: {
      ...(input.name ? { name: input.name } : {}),
      ...(input.active !== undefined ? { active: input.active } : {}),
      ...(prices ? { prices } : {}),
    },
  });
  await log(ctx, a, 'plan.changed', 'plan', p.id, {
    code,
    before: p.prices,
    after: prices ?? p.prices,
    active: input.active,
  });
  return row;
}

/** Setting a real price marks the pack as no longer sample-priced, so live checkouts may sell it. */
export async function updatePack(
  ctx: AppContext,
  a: AdminActor,
  code: string,
  input: { active?: boolean | undefined; prices?: { XAF: number | null; USD: number | null } | undefined },
) {
  const p = await ctx.sysDb.creditPack.findUnique({ where: { code } });
  if (!p) throw new AppError('not_found');
  const prices = input.prices ? { XAF: Money(input.prices.XAF), USD: Money(input.prices.USD) } : undefined;
  const row = await ctx.sysDb.creditPack.update({
    where: { code },
    data: {
      ...(input.active !== undefined ? { active: input.active } : {}),
      ...(prices ? { prices, sample: false } : {}),
    },
  });
  await log(ctx, a, 'credit_pack.changed', 'credit_pack', p.id, {
    code,
    before: p.prices,
    after: prices ?? p.prices,
    active: input.active,
  });
  return row;
}

// ───────────────────────────── Platform app credentials ─────────────────────────────

export async function listCredentials(ctx: AppContext) {
  const rows = await ctx.sysDb.platformCredential.findMany({
    select: { key: true, last4: true, updatedAt: true, updatedBy: true },
  });
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return PLATFORM_CREDENTIALS.map((c) => {
    const r = byKey.get(c.key);
    const fromEnv = process.env[c.env];
    return {
      key: c.key,
      platform: c.platform,
      secret: c.secret,
      source: (r ? 'console' : fromEnv ? 'environment' : 'missing') as 'console' | 'environment' | 'missing',
      last4: r ? r.last4 : fromEnv ? last4(fromEnv) : null,
      updatedAt: r?.updatedAt ?? null,
    };
  });
}

/** Applies a credential change to this API process at once (the worker picks it up within 5 minutes). */
async function refreshApps(ctx: AppContext) {
  const apps = ctx.apps as unknown as { refresh?: () => Promise<void> };
  await apps.refresh?.();
}

export async function setCredential(ctx: AppContext, a: AdminActor, key: string, value: string) {
  if (!credentialSpec(key)) throw new AppError('not_found');
  const valueEnc = ctx.keys.sealPlatform(value, credentialContext(key));
  await ctx.sysDb.platformCredential.upsert({
    where: { key },
    update: { valueEnc, last4: last4(value), updatedBy: a.userId, updatedAt: ctx.now() },
    create: { key, valueEnc, last4: last4(value), updatedBy: a.userId },
  });
  await log(ctx, a, 'platform_credential.set', 'platform_credential', key, { last4: last4(value) });
  await refreshApps(ctx);
}

export async function clearCredential(ctx: AppContext, a: AdminActor, key: string) {
  const n = await ctx.sysDb.platformCredential.deleteMany({ where: { key } });
  if (!n.count) throw new AppError('not_found');
  await log(ctx, a, 'platform_credential.cleared', 'platform_credential', key);
  await refreshApps(ctx);
}

// ───────────────────────────── Feature flags ─────────────────────────────

export async function listFlags(ctx: AppContext) {
  const rows = await ctx.sysDb.featureFlag.findMany({ orderBy: [{ key: 'asc' }, { tenantId: 'asc' }] });
  const tenants = await ctx.sysDb.tenant.findMany({
    where: { id: { in: rows.flatMap((r) => (r.tenantId ? [r.tenantId] : [])) } },
    select: { id: true, name: true },
  });
  const names = new Map(tenants.map((t) => [t.id, t.name]));
  return rows.map((r) => ({ ...r, tenantName: r.tenantId ? (names.get(r.tenantId) ?? null) : null }));
}

export async function saveFlag(
  ctx: AppContext,
  a: AdminActor,
  input: {
    key: string;
    tenantId?: string | null | undefined;
    enabled: boolean;
    rollout: number;
    description: string;
  },
) {
  if (!FLAG_KEY_RE.test(input.key)) throw new AppError('validation_failed', 'key', { key: 'invalid' });
  if (
    input.tenantId &&
    !(await ctx.sysDb.tenant.findUnique({ where: { id: input.tenantId }, select: { id: true } }))
  )
    throw new AppError('validation_failed', 'tenant', { tenantId: 'not_found' });
  const tenantId = input.tenantId ?? null;
  const existing = await ctx.sysDb.featureFlag.findFirst({ where: { key: input.key, tenantId } });
  const data = { enabled: input.enabled, rollout: input.rollout, description: input.description };
  const row = existing
    ? await ctx.sysDb.featureFlag.update({ where: { id: existing.id }, data })
    : await ctx.sysDb.featureFlag.create({
        data: { key: input.key, tenantId, ...data, createdBy: a.userId },
      });
  await log(ctx, a, existing ? 'flag.changed' : 'flag.created', 'feature_flag', row.id, {
    key: input.key,
    tenantId,
    ...data,
  });
  return row;
}

export async function deleteFlag(ctx: AppContext, a: AdminActor, id: string) {
  const f = await ctx.sysDb.featureFlag.findUnique({ where: { id } });
  if (!f) throw new AppError('not_found');
  await ctx.sysDb.featureFlag.delete({ where: { id } });
  await log(ctx, a, 'flag.deleted', 'feature_flag', id, { key: f.key, tenantId: f.tenantId });
}

/** Flags that are on for an organisation (any signed-in member may ask; read through md_app, flags are reference data). */
export async function flagsForTenant(ctx: AppContext, tenantId: string) {
  const rows = await withTenant(ctx.db, tenantId, (tx) =>
    tx.featureFlag.findMany({
      where: { OR: [{ tenantId: null }, { tenantId }] },
      select: { key: true, tenantId: true, enabled: true, rollout: true },
    }),
  );
  return flagsFor(rows, tenantId);
}

// ───────────────────────────── System health ─────────────────────────────

type Check = { id: string; status: 'ok' | 'degraded' | 'down'; detail: string; ms: number };

async function timed(id: string, fn: () => Promise<string>): Promise<Check> {
  const t0 = Date.now();
  try {
    const detail = await Promise.race([
      fn(),
      new Promise<string>((_, rej) => setTimeout(() => rej(new Error('timeout')), 3000)),
    ]);
    return {
      id,
      status: detail.startsWith('!') ? 'degraded' : 'ok',
      detail: detail.replace(/^!/, ''),
      ms: Date.now() - t0,
    };
  } catch (e) {
    return { id, status: 'down', detail: (e as Error).message.slice(0, 120), ms: Date.now() - t0 };
  }
}

export async function systemHealth(ctx: AppContext) {
  const checks = await Promise.all([
    timed('database', async () => {
      await ctx.sysDb.$queryRaw`SELECT 1`;
      return 'reachable';
    }),
    timed('redis', async () => {
      await ctx.redis.set('md:health:api', String(ctx.now().getTime()), 'EX', 120);
      return 'reachable';
    }),
    timed('storage', async () => {
      await ctx.storage.head('health/ping');
      return 'reachable';
    }),
    timed('worker', async () => {
      const raw = await ctx.redis.get('md:health:worker');
      if (!raw) throw new Error('no heartbeat in the last 2 minutes');
      const hb = JSON.parse(raw) as { at: number; clamd: string; version?: string };
      const age = Math.round((ctx.now().getTime() - hb.at) / 1000);
      return `${hb.clamd === 'ok' ? '' : '!'}heartbeat ${age}s ago · virus scanner ${hb.clamd}`;
    }),
  ]);
  const queues = await Promise.all(
    (['publish', 'media', 'render', 'engage', 'growth', 'admin', 'webhooks'] as const).map(async (name) => {
      const c = await ctx.queues[name]
        .getJobCounts('waiting', 'active', 'delayed', 'failed')
        .catch(() => null);
      return {
        name,
        waiting: c?.waiting ?? null,
        active: c?.active ?? null,
        delayed: c?.delayed ?? null,
        failed: c?.failed ?? null,
      };
    }),
  );
  const c = ctx.config;
  const modes = {
    connectors: c.CONNECTORS_MODE,
    payments: c.PAYMENTS_MODE,
    sms: c.SMS_MODE,
    ai: c.AI_MODE,
    seo: c.SEO_MODE,
    ads: c.ADS_MODE,
    adminAccess: c.ADMIN_ACCESS,
  };
  const status: Check['status'] = checks.some((x) => x.status === 'down')
    ? 'down'
    : checks.some((x) => x.status === 'degraded')
      ? 'degraded'
      : 'ok';
  return { status, checks, queues, modes, environment: c.NODE_ENV, checkedAt: ctx.now() };
}

// ───────────────────────────── Support tickets ─────────────────────────────

export type TicketStatus = 'open' | 'waiting_on_customer' | 'waiting_on_digisol' | 'closed';

export async function adminListTickets(ctx: AppContext, q: { status?: TicketStatus | undefined }) {
  const rows = await ctx.sysDb.supportTicket.findMany({
    where: q.status ? { status: q.status } : { status: { not: 'closed' } },
    orderBy: [{ updatedAt: 'desc' }],
    take: 200,
    include: { _count: { select: { messages: true } } },
  });
  const tenants = await ctx.sysDb.tenant.findMany({
    where: { id: { in: [...new Set(rows.map((r) => r.tenantId))] } },
    select: { id: true, name: true },
  });
  const names = new Map(tenants.map((t) => [t.id, t.name]));
  return rows.map(({ _count, ...r }) => ({
    ...r,
    tenantName: names.get(r.tenantId) ?? null,
    messages: _count.messages,
  }));
}

async function withAuthors<T extends { authorId: string }>(ctx: AppContext, msgs: T[]) {
  const users = await ctx.sysDb.user.findMany({
    where: { id: { in: [...new Set(msgs.map((m) => m.authorId))] } },
    select: { id: true, name: true },
  });
  const names = new Map(users.map((u) => [u.id, u.name]));
  return msgs.map((m) => ({ ...m, authorName: names.get(m.authorId) ?? null }));
}

export async function adminGetTicket(ctx: AppContext, id: string) {
  const t = await ctx.sysDb.supportTicket.findUnique({
    where: { id },
    include: { messages: { orderBy: { createdAt: 'asc' } } },
  });
  if (!t) throw new AppError('not_found');
  const tenant = await ctx.sysDb.tenant.findUnique({ where: { id: t.tenantId }, select: { name: true } });
  return { ...t, tenantName: tenant?.name ?? null, messages: await withAuthors(ctx, t.messages) };
}

export async function adminReply(
  ctx: AppContext,
  a: AdminActor,
  id: string,
  body: string,
  status?: TicketStatus,
) {
  const t = await ctx.sysDb.supportTicket.findUnique({ where: { id } });
  if (!t) throw new AppError('not_found');
  const next = status ?? 'waiting_on_customer';
  await ctx.sysDb.$transaction([
    ctx.sysDb.supportMessage.create({
      data: { tenantId: t.tenantId, ticketId: id, authorId: a.userId, fromStaff: true, body },
    }),
    ctx.sysDb.supportTicket.update({
      where: { id },
      data: {
        status: next,
        assigneeId: t.assigneeId ?? a.userId,
        closedAt: next === 'closed' ? ctx.now() : null,
      },
    }),
  ]);
  await log(ctx, a, 'support.staff_replied', 'support_ticket', id, { status: next }, t.tenantId);
}

export async function adminUpdateTicket(
  ctx: AppContext,
  a: AdminActor,
  id: string,
  input: {
    status?: TicketStatus | undefined;
    priority?: 'low' | 'normal' | 'high' | 'urgent' | undefined;
    assigneeId?: string | null | undefined;
  },
) {
  const t = await ctx.sysDb.supportTicket.findUnique({ where: { id } });
  if (!t) throw new AppError('not_found');
  await ctx.sysDb.supportTicket.update({
    where: { id },
    data: { ...input, ...(input.status ? { closedAt: input.status === 'closed' ? ctx.now() : null } : {}) },
  });
  await log(ctx, a, 'support.ticket_changed', 'support_ticket', id, input, t.tenantId);
}

// Customer side (any member of the organisation; read through md_app with RLS)

export async function myTickets(ctx: AppContext, tenantId: string) {
  return withTenant(ctx.db, tenantId, (tx) =>
    tx.supportTicket.findMany({
      orderBy: { updatedAt: 'desc' },
      take: 100,
      include: { _count: { select: { messages: true } } },
    }),
  );
}

export async function openTicket(
  ctx: AppContext,
  tenantId: string,
  userId: string,
  input: { subject: string; category: string; priority: string; body: string },
  meta: RequestMeta,
) {
  const t = await withTenant(ctx.db, tenantId, async (tx) => {
    const t = await tx.supportTicket.create({
      data: {
        tenantId,
        subject: input.subject,
        category: input.category,
        priority: input.priority,
        createdBy: userId,
        status: 'waiting_on_digisol',
      },
    });
    await tx.supportMessage.create({
      data: { tenantId, ticketId: t.id, authorId: userId, body: input.body },
    });
    return t;
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId,
    actorId: userId,
    actorType: 'user',
    action: 'support.ticket_opened',
    entityType: 'support_ticket',
    entityId: t.id,
    data: { number: t.number },
    ...meta,
  });
  return t;
}

export async function getMyTicket(ctx: AppContext, tenantId: string, id: string) {
  const t = await withTenant(ctx.db, tenantId, (tx) =>
    tx.supportTicket.findUnique({ where: { id }, include: { messages: { orderBy: { createdAt: 'asc' } } } }),
  );
  if (!t) throw new AppError('not_found');
  return { ...t, messages: await withAuthors(ctx, t.messages) };
}

export async function replyMyTicket(
  ctx: AppContext,
  tenantId: string,
  userId: string,
  id: string,
  body: string,
) {
  await withTenant(ctx.db, tenantId, async (tx) => {
    const t = await tx.supportTicket.findUnique({ where: { id } });
    if (!t) throw new AppError('not_found');
    if (t.status === 'closed') throw new AppError('conflict', 'ticket is closed');
    await tx.supportMessage.create({ data: { tenantId, ticketId: id, authorId: userId, body } });
    await tx.supportTicket.update({ where: { id }, data: { status: 'waiting_on_digisol' } });
  });
}

export async function closeMyTicket(ctx: AppContext, tenantId: string, id: string) {
  const n = await withTenant(ctx.db, tenantId, (tx) =>
    tx.supportTicket.updateMany({
      where: { id, status: { not: 'closed' } },
      data: { status: 'closed', closedAt: ctx.now() },
    }),
  );
  if (!n.count) throw new AppError('not_found');
}
