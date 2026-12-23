/**
 * Unified Inbox (3.4): comments, direct messages, WhatsApp and mentions from connected channels in one list, with
 * assignment, SLAs, saved replies and the platforms' reply rules (WhatsApp 24-hour window and paid service replies,
 * Instagram/Messenger human-agent tag, YouTube quota, TikTok linked out). Replies are sent by the worker.
 */
import { AppError } from '@md/core';
import { Prisma, withTenant, type TenantTx } from '@md/db';
import {
  inboxSupport,
  messagingWindow,
  slaDue,
  slaState,
  whatsappReplyCost,
  youtubeRepliesLeft,
  YOUTUBE_REPLY_UNITS,
  WHATSAPP_FREE_SERVICE_PER_MONTH,
  type InboxKind,
  type InboxPlatform,
  type Priority,
} from '@md/engage';
import { emit } from '@md/publishing';
import type { AppContext } from '../context.js';
import { audit } from './audit.js';
import { allowed, memberNames, must, type EActor } from './engage-common.js';
import { notifyMany } from './notify.js';

const KINDS: InboxKind[] = ['comment', 'direct_message', 'whatsapp', 'mention', 'review'];
const PRIORITIES: Priority[] = ['low', 'normal', 'high', 'urgent'];
/** WhatsApp service reply price per message beyond the free tier (XAF, Meta rate card for Cameroon, research F3). */
export const WHATSAPP_SERVICE_RATE_XAF = 9;

export interface ThreadQuery {
  kind?: InboxKind | undefined;
  status?: 'open' | 'pending' | 'closed' | undefined;
  assignee?: string | undefined; // 'me' | 'none' | user id
  channelId?: string | undefined;
  priority?: Priority | undefined;
  sla?: 'breached' | 'due_soon' | undefined;
  q?: string | undefined;
}

function monthStart(now: Date) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export async function listThreads(ctx: AppContext, a: EActor, q: ThreadQuery) {
  must(a, 'inbox:view');
  const now = ctx.now();
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.inboxThread.findMany({
      where: {
        workspaceId: a.workspaceId,
        ...(q.kind ? { kind: q.kind } : {}),
        status: q.status ?? { not: 'closed' },
        ...(q.channelId ? { channelId: q.channelId } : {}),
        ...(q.priority ? { priority: q.priority } : {}),
        ...(q.assignee === 'me'
          ? { assigneeId: a.userId }
          : q.assignee === 'none'
            ? { assigneeId: null }
            : q.assignee
              ? { assigneeId: q.assignee }
              : {}),
        ...(q.sla === 'breached'
          ? { slaDueAt: { lt: now } }
          : q.sla === 'due_soon'
            ? { slaDueAt: { gte: now, lt: new Date(now.getTime() + 3_600_000) } }
            : {}),
        ...(q.q
          ? {
              OR: [
                { subject: { contains: q.q, mode: 'insensitive' as const } },
                { messages: { some: { body: { contains: q.q, mode: 'insensitive' as const } } } },
              ],
            }
          : {}),
      },
      include: { messages: { orderBy: { sentAt: 'desc' }, take: 1 } },
      orderBy: [{ lastMessageAt: 'desc' }],
      take: 200,
    }),
  );
  const channels = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.channel.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.channelId))] } },
      select: { id: true, name: true, platform: true },
    }),
  );
  const names = await memberNames(
    ctx,
    a.tenantId,
    rows.map((r) => r.assigneeId),
  );
  return rows.map((t) => {
    const ch = channels.find((c) => c.id === t.channelId);
    const last = t.messages[0];
    return {
      id: t.id,
      kind: t.kind,
      status: t.status,
      priority: t.priority,
      subject: t.subject,
      channelId: t.channelId,
      channelName: ch?.name ?? '',
      platform: ch?.platform ?? null,
      assigneeId: t.assigneeId,
      assigneeName: t.assigneeId ? (names.get(t.assigneeId) ?? null) : null,
      unread: t.unread,
      lastMessageAt: t.lastMessageAt,
      preview: last
        ? { body: last.body.slice(0, 160), authorName: last.authorName, direction: last.direction }
        : null,
      sla: slaState(t.slaDueAt, now),
      slaDueAt: t.slaDueAt,
      windowExpiresAt: t.windowExpiresAt,
    };
  });
}

async function loadThread(tx: TenantTx, a: EActor, id: string) {
  const t = await tx.inboxThread.findFirst({ where: { id, workspaceId: a.workspaceId } });
  if (!t) throw new AppError('not_found');
  const ch = await tx.channel.findUnique({
    where: { id: t.channelId },
    select: { id: true, name: true, platform: true, handle: true, health: true },
  });
  if (!ch) throw new AppError('not_found', 'channel');
  return { t, ch };
}

async function replyBudget(tx: TenantTx, a: EActor, platform: string, channelId: string, now: Date) {
  if (platform === 'whatsapp') {
    const sent = await tx.inboxMessage.count({
      where: {
        direction: 'outbound',
        status: { in: ['sent', 'queued'] },
        template: null,
        sentAt: { gte: monthStart(now) },
        thread: { channelId },
      },
    });
    const cost = whatsappReplyCost(sent, WHATSAPP_SERVICE_RATE_XAF);
    return {
      kind: 'whatsapp' as const,
      sentThisMonth: sent,
      freeLimit: WHATSAPP_FREE_SERVICE_PER_MONTH,
      nextReplyCostMinor: cost.costMinor,
      currency: 'XAF',
    };
  }
  if (platform === 'youtube') {
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const sent = await tx.inboxMessage.count({
      where: {
        direction: 'outbound',
        status: { in: ['sent', 'queued'] },
        sentAt: { gte: today },
        thread: { channel: { platform: 'youtube' }, tenantId: a.tenantId },
      },
    });
    return { kind: 'youtube' as const, repliesLeft: youtubeRepliesLeft(sent * YOUTUBE_REPLY_UNITS) };
  }
  return null;
}

export async function getThread(ctx: AppContext, a: EActor, id: string) {
  must(a, 'inbox:view');
  const now = ctx.now();
  const data = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const { t, ch } = await loadThread(tx, a, id);
    const messages = await tx.inboxMessage.findMany({
      where: { threadId: id },
      orderBy: { sentAt: 'asc' },
      take: 500,
    });
    if (t.unread) await tx.inboxThread.update({ where: { id }, data: { unread: 0 } });
    const contact = t.contactId
      ? await tx.contact.findUnique({
          where: { id: t.contactId },
          select: { id: true, name: true, phoneE164: true, locale: true },
        })
      : null;
    return { t, ch, messages, contact, budget: await replyBudget(tx, a, ch.platform, ch.id, now) };
  });
  const { t, ch } = data;
  const lastIn = [...data.messages].reverse().find((m) => m.direction === 'inbound');
  const win = messagingWindow(ch.platform as InboxPlatform, t.kind, lastIn?.sentAt ?? null, now);
  const support = inboxSupport(ch.platform as InboxPlatform);
  const names = await memberNames(ctx, a.tenantId, [t.assigneeId, ...data.messages.map((m) => m.sentById)]);
  return {
    id: t.id,
    kind: t.kind,
    status: t.status,
    priority: t.priority,
    subject: t.subject,
    channel: { id: ch.id, name: ch.name, platform: ch.platform, handle: ch.handle, health: ch.health },
    externalObjectId: t.externalObjectId,
    assigneeId: t.assigneeId,
    assigneeName: t.assigneeId ? (names.get(t.assigneeId) ?? null) : null,
    sla: slaState(t.slaDueAt, now),
    slaDueAt: t.slaDueAt,
    window: { ...win, closesAt: win.closesAt?.toISOString() ?? null },
    canReply: support.reply && allowed(a, 'inbox:reply') && ch.health !== 'reconnect_needed',
    supportNote: support.note ?? null,
    budget: data.budget,
    contact: data.contact,
    messages: data.messages.map((m) => ({
      id: m.id,
      direction: m.direction,
      body: m.body,
      authorName:
        m.direction === 'outbound' && m.sentById ? (names.get(m.sentById) ?? m.authorName) : m.authorName,
      sentAt: m.sentAt,
      status: m.status,
      template: m.template,
      costMinor: Number(m.costMinor),
      error: (m.error as { message?: string } | null)?.message ?? null,
      attachments: m.attachments as unknown[],
    })),
  };
}

export interface ReplyInput {
  text: string;
  /** WhatsApp after 24 hours: an approved template name and language. */
  template?: { name: string; language: string } | undefined;
  /** The person accepts the shown cost (WhatsApp beyond the free tier). */
  acceptCostMinor?: number | undefined;
  close?: boolean | undefined;
}

export async function reply(ctx: AppContext, a: EActor, id: string, p: ReplyInput) {
  must(a, 'inbox:reply');
  const now = ctx.now();
  const res = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const { t, ch } = await loadThread(tx, a, id);
    const support = inboxSupport(ch.platform as InboxPlatform);
    if (!support.reply)
      throw new AppError('conflict', 'replies are not possible on this platform', {
        reply: support.note ?? 'not_supported',
      });
    if (ch.health === 'reconnect_needed')
      throw new AppError('conflict', 'reconnect the channel first', { channel: 'reconnect_needed' });
    const lastIn = await tx.inboxMessage.findFirst({
      where: { threadId: id, direction: 'inbound' },
      orderBy: { sentAt: 'desc' },
    });
    const win = messagingWindow(ch.platform as InboxPlatform, t.kind, lastIn?.sentAt ?? null, now);
    let humanAgent = false;
    if (!win.open) {
      if (win.whenClosed === 'template' && !p.template)
        throw new AppError('conflict', 'the 24-hour window is closed; use an approved template', {
          reply: 'template_required',
        });
      if (win.whenClosed === 'not_allowed')
        throw new AppError('conflict', 'this conversation can no longer be answered here', {
          reply: 'window_closed',
        });
      if (win.whenClosed === 'human_agent') humanAgent = true;
    }
    let costMinor = 0;
    const budget = await replyBudget(tx, a, ch.platform, ch.id, now);
    if (budget?.kind === 'whatsapp' && !p.template) {
      costMinor = budget.nextReplyCostMinor;
      if (costMinor > 0 && p.acceptCostMinor !== costMinor)
        throw new AppError('conflict', 'this reply is charged', { cost: String(costMinor) });
    }
    if (budget?.kind === 'youtube' && budget.repliesLeft <= 0)
      throw new AppError('rate_limited', 'YouTube reply quota used up for today', { reply: 'youtube_quota' });
    const m = await tx.inboxMessage.create({
      data: {
        tenantId: a.tenantId,
        threadId: id,
        direction: 'outbound',
        body: p.text,
        sentById: a.userId,
        sentAt: now,
        status: 'queued',
        template: p.template ? `${p.template.name}:${p.template.language}` : null,
        costMinor: BigInt(costMinor),
        error: humanAgent ? { humanAgent: true } : undefined,
      },
    });
    await tx.inboxThread.update({
      where: { id },
      data: {
        lastMessageAt: now,
        slaDueAt: null,
        status: p.close ? 'closed' : 'pending',
        ...(t.assigneeId ? {} : { assigneeId: a.userId }),
      },
    });
    return { messageId: m.id, platform: ch.platform };
  });
  await ctx.queues.engage.add(
    'reply',
    { task: 'reply', tenantId: a.tenantId, messageId: res.messageId },
    { jobId: `reply-${res.messageId}` },
  );
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'inbox.replied',
    entityType: 'inbox_thread',
    entityId: id,
    data: { platform: res.platform, template: !!p.template },
    ...a.meta,
  });
  await emit(ctx.redis, a.tenantId, { type: 'inbox.updated', workspaceId: a.workspaceId, id });
  return getThread(ctx, a, id);
}

/** Retries a failed reply (a person decides, because the platform may have delivered the first attempt). */
export async function retryReply(ctx: AppContext, a: EActor, threadId: string, messageId: string) {
  must(a, 'inbox:reply');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    await loadThread(tx, a, threadId);
    const m = await tx.inboxMessage.findFirst({ where: { id: messageId, threadId, direction: 'outbound' } });
    if (!m) throw new AppError('not_found');
    if (m.status !== 'failed') throw new AppError('conflict', `reply is ${m.status}`);
    await tx.inboxMessage.update({
      where: { id: messageId },
      data: { status: 'queued', error: Prisma.DbNull },
    });
  });
  await ctx.queues.engage.add(
    'reply',
    { task: 'reply', tenantId: a.tenantId, messageId },
    { jobId: `reply-${messageId}-${ctx.now().getTime()}` },
  );
  return getThread(ctx, a, threadId);
}

export async function updateThread(
  ctx: AppContext,
  a: EActor,
  id: string,
  p: {
    status?: 'open' | 'pending' | 'closed' | undefined;
    priority?: Priority | undefined;
    assigneeId?: string | null | undefined;
  },
) {
  if (p.assigneeId !== undefined) must(a, 'inbox:assign');
  else must(a, 'inbox:reply');
  const r = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const { t } = await loadThread(tx, a, id);
    if (p.assigneeId) {
      const ok = await tx.membership.findFirst({
        where: { userId: p.assigneeId, OR: [{ workspaceId: a.workspaceId }, { workspaceId: null }] },
      });
      if (!ok) throw new AppError('validation_failed', 'not in this workspace', { assigneeId: 'unknown' });
    }
    const lastIn = p.priority
      ? await tx.inboxMessage.findFirst({
          where: { threadId: id, direction: 'inbound' },
          orderBy: { sentAt: 'desc' },
        })
      : null;
    const updated = await tx.inboxThread.update({
      where: { id },
      data: {
        ...(p.status ? { status: p.status } : {}),
        ...(p.priority
          ? {
              priority: p.priority,
              ...(t.slaDueAt && lastIn ? { slaDueAt: slaDue(lastIn.sentAt, p.priority) } : {}),
            }
          : {}),
        ...(p.assigneeId !== undefined ? { assigneeId: p.assigneeId } : {}),
        ...(p.status === 'closed' ? { slaDueAt: null } : {}),
      },
    });
    return { t, updated };
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'inbox.updated',
    entityType: 'inbox_thread',
    entityId: id,
    data: p,
    ...a.meta,
  });
  if (p.assigneeId && p.assigneeId !== a.userId && p.assigneeId !== r.t.assigneeId)
    await notifyMany(ctx, a.tenantId, [p.assigneeId], {
      event: 'inbox.assigned',
      severity: 'info',
      title: 'A conversation was assigned to you',
      body: r.t.subject ?? '',
      link: `/inbox/all-messages?thread=${id}`,
      workspaceId: a.workspaceId,
    });
  await emit(ctx.redis, a.tenantId, { type: 'inbox.updated', workspaceId: a.workspaceId, id });
  return getThread(ctx, a, id);
}

export async function inboxCounts(ctx: AppContext, a: EActor) {
  must(a, 'inbox:view');
  const now = ctx.now();
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const byKind = await tx.inboxThread.groupBy({
      by: ['kind'],
      where: { workspaceId: a.workspaceId, status: { not: 'closed' } },
      _count: true,
      _sum: { unread: true },
    });
    const breached = await tx.inboxThread.count({
      where: { workspaceId: a.workspaceId, status: { not: 'closed' }, slaDueAt: { lt: now } },
    });
    const mine = await tx.inboxThread.count({
      where: { workspaceId: a.workspaceId, status: { not: 'closed' }, assigneeId: a.userId },
    });
    return {
      kinds: Object.fromEntries(
        KINDS.map((k) => [
          k,
          {
            open: byKind.find((x) => x.kind === k)?._count ?? 0,
            unread: byKind.find((x) => x.kind === k)?._sum.unread ?? 0,
          },
        ]),
      ),
      breached,
      mine,
    };
  });
}

/** Assignments & SLA: open load and breaches per person, and the SLA targets. */
export async function slaBoard(ctx: AppContext, a: EActor) {
  must(a, 'inbox:view');
  const now = ctx.now();
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.inboxThread.findMany({
      where: { workspaceId: a.workspaceId, status: { not: 'closed' } },
      select: { assigneeId: true, slaDueAt: true, priority: true },
    }),
  );
  const since = new Date(now.getTime() - 7 * 86_400_000);
  const firsts = await withTenant(
    ctx.db,
    a.tenantId,
    (tx) =>
      tx.$queryRaw<{ assignee: string | null; median_min: number | null; n: number }[]>`
      WITH firsts AS (
        SELECT t.assignee_id AS assignee,
               min(o.sent_at) FILTER (WHERE o.direction = 'outbound') AS replied,
               min(o.sent_at) FILTER (WHERE o.direction = 'inbound') AS received
          FROM inbox_threads t JOIN inbox_messages o ON o.thread_id = t.id
         WHERE t.workspace_id = ${a.workspaceId}::uuid AND t.created_at >= ${since}
         GROUP BY t.id, t.assignee_id)
      SELECT assignee, percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM replied - received) / 60)::float AS median_min, count(*)::int AS n
        FROM firsts WHERE replied IS NOT NULL AND received IS NOT NULL AND replied > received GROUP BY assignee`,
  );
  const ids = [...new Set(rows.map((r) => r.assigneeId))];
  const names = await memberNames(ctx, a.tenantId, ids);
  return {
    targets: Object.fromEntries(
      PRIORITIES.map((p) => [p, { hours: { urgent: 1, high: 4, normal: 24, low: 72 }[p] }]),
    ),
    people: ids.map((id) => {
      const mine = rows.filter((r) => r.assigneeId === id);
      const f = firsts.find((x) => x.assignee === id);
      return {
        userId: id,
        name: id ? (names.get(id) ?? null) : null,
        open: mine.length,
        breached: mine.filter((r) => slaState(r.slaDueAt, now) === 'breached').length,
        dueSoon: mine.filter((r) => slaState(r.slaDueAt, now) === 'due_soon').length,
        medianFirstReplyMin: f?.median_min ?? null,
        replied7d: f?.n ?? 0,
      };
    }),
  };
}

// ── Saved replies ────────────────────────────────────────────────────────────────────────────────────────────────

export async function listSavedReplies(ctx: AppContext, a: EActor) {
  must(a, 'inbox:view');
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.savedReply.findMany({
      where: { workspaceId: a.workspaceId, deletedAt: null },
      orderBy: { title: 'asc' },
    }),
  );
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    body: r.body,
    locale: r.locale,
    shortcut: r.shortcut,
    kinds: r.kinds,
    updatedAt: r.updatedAt,
  }));
}

export async function saveSavedReply(
  ctx: AppContext,
  a: EActor,
  id: string | null,
  p: {
    title: string;
    body: string;
    locale: string;
    shortcut?: string | null | undefined;
    kinds?: string[] | undefined;
  },
) {
  must(a, 'inbox:reply');
  const r = await withTenant(ctx.db, a.tenantId, async (tx) => {
    if (p.shortcut) {
      const dup = await tx.savedReply.findFirst({
        where: {
          workspaceId: a.workspaceId,
          shortcut: p.shortcut,
          deletedAt: null,
          ...(id ? { id: { not: id } } : {}),
        },
      });
      if (dup) throw new AppError('validation_failed', 'shortcut in use', { shortcut: 'taken' });
    }
    const data = {
      title: p.title,
      body: p.body,
      locale: p.locale,
      shortcut: p.shortcut ?? null,
      kinds: (p.kinds ?? []).filter((k) => KINDS.includes(k as InboxKind)),
    };
    if (!id)
      return tx.savedReply.create({
        data: { ...data, tenantId: a.tenantId, workspaceId: a.workspaceId, createdBy: a.userId },
      });
    const cur = await tx.savedReply.findFirst({ where: { id, workspaceId: a.workspaceId, deletedAt: null } });
    if (!cur) throw new AppError('not_found');
    return tx.savedReply.update({ where: { id }, data });
  });
  return { id: r.id };
}

export async function deleteSavedReply(ctx: AppContext, a: EActor, id: string) {
  must(a, 'inbox:reply');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const cur = await tx.savedReply.findFirst({ where: { id, workspaceId: a.workspaceId, deletedAt: null } });
    if (!cur) throw new AppError('not_found');
    await tx.savedReply.update({ where: { id }, data: { deletedAt: ctx.now() } });
  });
}
