/**
 * Notifications (3.4): Notification Center, per-person channels and quiet hours, workspace rules and the Delivery Log.
 * A person only ever sees their own notices; rules and the delivery log need notification:rules_manage.
 */
import { AppError, ROLES } from '@md/core';
import { Prisma, withTenant } from '@md/db';
import {
  defaultChannels,
  NOTIFY_EVENTS,
  validQuietHours,
  type NotifyEvent,
  type QuietHours,
} from '@md/engage';
import type { AppContext } from '../context.js';
import { audit } from './audit.js';
import { must, type EActor } from './engage-common.js';

export async function listNotifications(
  ctx: AppContext,
  a: EActor,
  q: { unread?: boolean | undefined; before?: Date | undefined },
) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const rows = await tx.notification.findMany({
      where: {
        userId: a.userId,
        ...(q.unread ? { readAt: null } : {}),
        ...(q.before ? { createdAt: { lt: q.before } } : {}),
        OR: [{ workspaceId: a.workspaceId }, { workspaceId: null }],
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    const unread = await tx.notification.count({
      where: { userId: a.userId, readAt: null, OR: [{ workspaceId: a.workspaceId }, { workspaceId: null }] },
    });
    return {
      unread,
      items: rows.map((n) => ({
        id: n.id,
        event: n.event,
        type: n.type,
        severity: n.severity,
        title: n.title,
        body: n.body,
        link: n.link,
        readAt: n.readAt,
        createdAt: n.createdAt,
      })),
    };
  });
}

export async function markRead(ctx: AppContext, a: EActor, ids: string[] | 'all') {
  await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.notification.updateMany({
      where: {
        userId: a.userId,
        readAt: null,
        ...(ids === 'all'
          ? { OR: [{ workspaceId: a.workspaceId }, { workspaceId: null }] }
          : { id: { in: ids } }),
      },
      data: { readAt: ctx.now() },
    }),
  );
  return listNotifications(ctx, a, {});
}

// ── My channels & quiet hours ────────────────────────────────────────────────────────────────────────────────────

export async function myPrefs(ctx: AppContext, a: EActor) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const prefs = await tx.notificationPref.findMany({ where: { userId: a.userId } });
    const me = await tx.user.findUnique({
      where: { id: a.userId },
      select: { quietHours: true, email: true },
    });
    return {
      email: me?.email ?? null,
      quietHours: (me?.quietHours as QuietHours | null) ?? null,
      events: (Object.keys(NOTIFY_EVENTS) as NotifyEvent[]).map((e) => {
        const p = prefs.find((x) => x.event === e);
        return {
          event: e,
          group: NOTIFY_EVENTS[e].group,
          critical: NOTIFY_EVENTS[e].critical,
          channels: p?.channels ?? defaultChannels(e),
          digest: p?.digest ?? false,
          custom: !!p,
        };
      }),
    };
  });
}

export async function setPrefs(
  ctx: AppContext,
  a: EActor,
  p: {
    events?: { event: string; channels: string[]; digest: boolean }[] | undefined;
    quietHours?: QuietHours | null | undefined;
  },
) {
  if (p.quietHours && !validQuietHours(p.quietHours))
    throw new AppError('validation_failed', 'quiet hours', { quietHours: 'invalid' });
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    for (const e of p.events ?? []) {
      if (!Object.hasOwn(NOTIFY_EVENTS, e.event))
        throw new AppError('validation_failed', 'event', { event: 'unknown' });
      const channels = ['in_app', ...e.channels.filter((c) => c === 'email')];
      await tx.notificationPref.upsert({
        where: { tenantId_userId_event: { tenantId: a.tenantId, userId: a.userId, event: e.event } },
        update: { channels, digest: e.digest },
        create: { tenantId: a.tenantId, userId: a.userId, event: e.event, channels, digest: e.digest },
      });
    }
    // Quiet hours belong to the person (users table, no tenant): only the signed-in user's own row is touched.
    if (p.quietHours !== undefined)
      await tx.user.update({
        where: { id: a.userId },
        data: { quietHours: p.quietHours === null ? Prisma.DbNull : (p.quietHours as object) },
      });
  });
  return myPrefs(ctx, a);
}

// ── Rules (workspace) ────────────────────────────────────────────────────────────────────────────────────────────

export interface RuleInput {
  event: string;
  roles: string[];
  userIds: string[];
  channels: string[];
  critical: boolean;
  active: boolean;
}

export async function listRules(ctx: AppContext, a: EActor) {
  must(a, 'notification:rules_manage');
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.notificationRule.findMany({
      where: { OR: [{ workspaceId: a.workspaceId }, { workspaceId: null }] },
      orderBy: { createdAt: 'asc' },
    }),
  );
  return rows.map((r) => {
    const rec = r.recipients as { roles?: string[]; userIds?: string[] };
    return {
      id: r.id,
      event: r.event,
      roles: rec.roles ?? [],
      userIds: rec.userIds ?? [],
      channels: r.channels,
      critical: r.critical,
      active: r.active,
      tenantWide: !r.workspaceId,
    };
  });
}

export async function saveRule(ctx: AppContext, a: EActor, id: string | null, p: RuleInput) {
  must(a, 'notification:rules_manage');
  if (!Object.hasOwn(NOTIFY_EVENTS, p.event))
    throw new AppError('validation_failed', 'event', { event: 'unknown' });
  if (p.roles.some((r) => !(ROLES as readonly string[]).includes(r) || r === 'super_admin'))
    throw new AppError('validation_failed', 'roles', { roles: 'invalid' });
  if (!p.roles.length && !p.userIds.length)
    throw new AppError('validation_failed', 'who', { roles: 'required' });
  const r = await withTenant(ctx.db, a.tenantId, async (tx) => {
    if (p.userIds.length) {
      const ok = await tx.membership.findMany({
        where: { userId: { in: p.userIds }, OR: [{ workspaceId: a.workspaceId }, { workspaceId: null }] },
        select: { userId: true },
      });
      if (new Set(ok.map((m) => m.userId)).size !== new Set(p.userIds).size)
        throw new AppError('validation_failed', 'people', { userIds: 'unknown' });
    }
    const data = {
      event: p.event,
      recipients: { roles: p.roles, userIds: p.userIds },
      channels: ['in_app', ...p.channels.filter((c) => c === 'email')],
      critical: p.critical,
      active: p.active,
    };
    if (!id)
      return tx.notificationRule.create({
        data: { ...data, tenantId: a.tenantId, workspaceId: a.workspaceId, createdBy: a.userId },
      });
    const cur = await tx.notificationRule.findFirst({ where: { id, workspaceId: a.workspaceId } });
    if (!cur) throw new AppError('not_found');
    return tx.notificationRule.update({ where: { id }, data });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: id ? 'notification_rule.updated' : 'notification_rule.created',
    entityType: 'notification_rule',
    entityId: r.id,
    data: { event: p.event, critical: p.critical },
    ...a.meta,
  });
  return { id: r.id };
}

export async function deleteRule(ctx: AppContext, a: EActor, id: string) {
  must(a, 'notification:rules_manage');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const cur = await tx.notificationRule.findFirst({ where: { id, workspaceId: a.workspaceId } });
    if (!cur) throw new AppError('not_found');
    await tx.notificationRule.delete({ where: { id } });
  });
}

// ── Delivery log ─────────────────────────────────────────────────────────────────────────────────────────────────

/** Email addresses are shown masked: the log proves delivery without becoming an address book. */
export function maskEmail(e: string): string {
  const [user, domain] = e.split('@');
  if (!user || !domain) return '•••';
  return `${user.slice(0, 1)}•••@${domain}`;
}

export async function deliveryLog(
  ctx: AppContext,
  a: EActor,
  q: { status?: string | undefined; channel?: string | undefined; before?: Date | undefined },
) {
  must(a, 'notification:rules_manage');
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const rows = await tx.$queryRaw<
      {
        id: string;
        channel: string;
        recipient: string;
        provider: string | null;
        status: string;
        error: string | null;
        sent_at: Date | null;
        created_at: Date;
        event: string | null;
        title: string | null;
        user_name: string | null;
      }[]
    >`
      SELECT d.id, d.channel, d.recipient, d.provider, d.status, d.error, d.sent_at, d.created_at, n.event, n.title, u.name AS user_name
        FROM notification_deliveries d
        LEFT JOIN notifications n ON n.id = d.notification_id
        LEFT JOIN users u ON u.id = n.user_id
       WHERE (n.workspace_id = ${a.workspaceId}::uuid OR n.workspace_id IS NULL)
         AND (${q.status ?? null}::text IS NULL OR d.status = ${q.status ?? null}::text)
         AND (${q.channel ?? null}::text IS NULL OR d.channel = ${q.channel ?? null}::text)
         AND d.created_at < ${q.before ?? new Date('9999-01-01')}
       ORDER BY d.created_at DESC LIMIT 200`;
    const stats = await tx.$queryRaw<{ status: string; n: number }[]>`
      SELECT d.status, count(*)::int AS n FROM notification_deliveries d LEFT JOIN notifications n ON n.id = d.notification_id
       WHERE (n.workspace_id = ${a.workspaceId}::uuid OR n.workspace_id IS NULL) AND d.created_at >= ${new Date(ctx.now().getTime() - 7 * 86_400_000)}
       GROUP BY d.status`;
    return {
      last7d: Object.fromEntries(stats.map((s) => [s.status, s.n])),
      items: rows.map((r) => ({
        id: r.id,
        channel: r.channel,
        recipient: r.channel === 'email' ? maskEmail(r.recipient) : (r.user_name ?? '—'),
        person: r.user_name,
        provider: r.provider,
        status: r.status,
        reason: r.error,
        event: r.event,
        title: r.title,
        sentAt: r.sent_at,
        createdAt: r.created_at,
      })),
    };
  });
}
