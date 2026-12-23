/**
 * Calendar & Scheduler (3.4): month/week/day view, queue time slots, best-time suggestions, Cameroon holidays and the
 * workspace's own events, and recurring posts. Times are stored in UTC and shown in the workspace's time zone.
 */
import { AppError } from '@md/core';
import { withTenant, type TenantTx } from '@md/db';
import {
  bestTimes,
  localParts,
  nextRun,
  upcomingRuns,
  validateRule,
  zonedTime,
  DEFAULT_TZ,
  MIN_POSTS,
  type RecurrenceRule,
} from '@md/engage';
import type { AppContext } from '../context.js';
import { audit } from './audit.js';
import { allowed, dateOnly, isoDay, must, type EActor } from './engage-common.js';
import { schedule, unschedule } from './posts.js';

const DAY = 86_400_000;

async function tzOf(tx: TenantTx, workspaceId: string) {
  const w = await tx.workspace.findUnique({ where: { id: workspaceId }, select: { timezone: true } });
  return w?.timezone ?? DEFAULT_TZ;
}

// ── Month / week / day ───────────────────────────────────────────────────────────────────────────────────────────

export interface CalendarItem {
  kind: 'post' | 'recurring' | 'holiday' | 'event';
  id: string;
  at: string;
  allDay: boolean;
  title: string;
  status?: string;
  platforms?: string[];
  campaignId?: string | null;
  postId?: string;
  estimated?: boolean;
}

export async function calendar(
  ctx: AppContext,
  a: EActor,
  q: { from: string; to: string; channelId?: string | undefined; campaignId?: string | undefined },
) {
  const from = dateOnly(q.from);
  const to = new Date(dateOnly(q.to).getTime() + DAY);
  if (to.getTime() - from.getTime() > 62 * DAY)
    throw new AppError('validation_failed', 'range too long', { to: 'max_62_days' });
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const tz = await tzOf(tx, a.workspaceId);
    const postWhere = {
      workspaceId: a.workspaceId,
      deletedAt: null,
      ...(q.campaignId ? { campaignId: q.campaignId } : {}),
      ...(q.channelId ? { versions: { some: { channelId: q.channelId } } } : {}),
    };
    const scheduled = await tx.schedule.findMany({
      where: { active: true, runAt: { gte: from, lt: to }, masterPost: postWhere },
      include: { masterPost: { include: { versions: { select: { platform: true } } } } },
      take: 1000,
    });
    const published = await tx.postVersion.findMany({
      where: {
        publishedAt: { gte: from, lt: to },
        masterPost: postWhere,
        ...(q.channelId ? { channelId: q.channelId } : {}),
      },
      include: {
        masterPost: { select: { id: true, title: true, body: true, campaignId: true, status: true } },
      },
      take: 1000,
    });
    const recurring = await tx.recurringPost.findMany({
      where: { workspaceId: a.workspaceId, active: true },
    });
    const recPosts = recurring.length
      ? await tx.masterPost.findMany({
          where: { id: { in: recurring.map((r) => r.masterPostId) } },
          select: { id: true, title: true, body: true },
        })
      : [];
    const events = await tx.calendarEvent.findMany({
      where: {
        date: { gte: from, lt: to },
        OR: [
          { tenantId: null, country: 'CM' },
          { tenantId: a.tenantId, OR: [{ workspaceId: null }, { workspaceId: a.workspaceId }] },
        ],
      },
      orderBy: { date: 'asc' },
    });

    const items: CalendarItem[] = [];
    const seenPublished = new Set<string>();
    for (const s of scheduled) {
      const p = s.masterPost;
      items.push({
        kind: 'post',
        id: `s:${s.id}`,
        postId: p.id,
        at: s.runAt.toISOString(),
        allDay: false,
        title: p.title ?? p.body.slice(0, 80),
        status: p.status,
        platforms: [...new Set(p.versions.map((v) => v.platform))],
        campaignId: p.campaignId,
      });
      if (['published', 'partially_published'].includes(p.status)) seenPublished.add(p.id);
    }
    const byPost = new Map<string, typeof published>();
    for (const v of published) byPost.set(v.masterPostId, [...(byPost.get(v.masterPostId) ?? []), v]);
    for (const [pid, vs] of byPost) {
      if (seenPublished.has(pid)) continue;
      const p = vs[0]!.masterPost;
      const first = vs.reduce((m, v) => (v.publishedAt! < m ? v.publishedAt! : m), vs[0]!.publishedAt!);
      items.push({
        kind: 'post',
        id: `p:${pid}`,
        postId: pid,
        at: first.toISOString(),
        allDay: false,
        title: p.title ?? p.body.slice(0, 80),
        status: p.status,
        platforms: [...new Set(vs.map((v) => v.platform))],
        campaignId: p.campaignId,
      });
    }
    for (const r of recurring) {
      const rule = r.rule as unknown as RecurrenceRule;
      const p = recPosts.find((x) => x.id === r.masterPostId);
      for (const at of upcomingRuns(
        rule,
        new Date(Math.max(from.getTime(), ctx.now().getTime())),
        62,
        r.runs,
      ).filter((d) => d < to))
        items.push({
          kind: 'recurring',
          id: `r:${r.id}:${at.getTime()}`,
          postId: r.masterPostId,
          at: at.toISOString(),
          allDay: false,
          title: p ? (p.title ?? p.body.slice(0, 80)) : '',
        });
    }
    // A tenant's own row for the same holiday (confirmed or moved date) replaces the shared estimate.
    const own = new Set(
      events.filter((e) => e.tenantId).map((e) => `${e.date.getUTCFullYear()}:${e.nameEn}`),
    );
    for (const e of events) {
      if (!e.tenantId && own.has(`${e.date.getUTCFullYear()}:${e.nameEn}`)) continue;
      items.push({
        kind: e.kind === 'holiday' || e.kind === 'observance' ? 'holiday' : 'event',
        id: `e:${e.id}`,
        at: isoDay(e.date),
        allDay: true,
        title: e.nameEn,
        estimated: e.estimated,
      });
    }
    items.sort((x, y) => x.at.localeCompare(y.at));
    return { timezone: tz, from: q.from, to: q.to, items };
  });
}

/** Drag-and-drop: moves a scheduled post to a new time (unschedule, then schedule again so Preflight re-runs). */
export async function reschedule(ctx: AppContext, a: EActor, postId: string, runAt: Date) {
  if (!allowed(a, 'post:publish')) throw new AppError('forbidden', 'missing post:publish');
  if (runAt.getTime() <= ctx.now().getTime() + 60_000)
    throw new AppError('validation_failed', 'pick a future time', { runAt: 'past' });
  const cur = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.masterPost.findFirst({
      where: { id: postId, workspaceId: a.workspaceId, deletedAt: null },
      select: { status: true },
    }),
  );
  if (!cur) throw new AppError('not_found');
  if (cur.status !== 'scheduled') throw new AppError('conflict', `post is ${cur.status}`);
  await unschedule(ctx, a, postId);
  return schedule(ctx, a, postId, { runAt });
}

// ── Queue & time slots ───────────────────────────────────────────────────────────────────────────────────────────

export async function listSlots(ctx: AppContext, a: EActor) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const tz = await tzOf(tx, a.workspaceId);
    const channels = await tx.channel.findMany({
      where: { workspaceId: a.workspaceId, deletedAt: null },
      select: { id: true, name: true, platform: true, handle: true },
      orderBy: { name: 'asc' },
    });
    const slots = await tx.timeSlot.findMany({
      where: { workspaceId: a.workspaceId },
      orderBy: [{ weekday: 'asc' }, { minute: 'asc' }],
    });
    const queued = await tx.schedule.groupBy({
      by: ['masterPostId'],
      where: {
        active: true,
        runAt: { gte: ctx.now() },
        masterPost: { workspaceId: a.workspaceId, deletedAt: null },
      },
    });
    return {
      timezone: tz,
      queued: queued.length,
      channels: channels.map((c) => ({
        ...c,
        slots: slots
          .filter((s) => s.channelId === c.id)
          .map((s) => ({ weekday: s.weekday, minute: s.minute })),
        next: nextSlotFor(
          slots.filter((s) => s.channelId === c.id),
          tz,
          ctx.now(),
        ),
      })),
    };
  });
}

function nextSlotFor(slots: { weekday: number; minute: number }[], tz: string, now: Date): string | null {
  if (!slots.length) return null;
  for (let d = 0; d < 8; d++) {
    const day = new Date(now.getTime() + d * DAY);
    const lp = localParts(day, tz);
    const todays = slots.filter((s) => s.weekday === lp.weekday).sort((x, y) => x.minute - y.minute);
    for (const s of todays) {
      const at = zonedTime(lp.year, lp.month, lp.day, Math.floor(s.minute / 60), s.minute % 60, tz);
      if (at.getTime() > now.getTime() + 60_000) return at.toISOString();
    }
  }
  return null;
}

export async function setSlots(
  ctx: AppContext,
  a: EActor,
  channelId: string,
  slots: { weekday: number; minute: number }[],
) {
  must(a, 'post:publish');
  const uniq = [...new Map(slots.map((s) => [`${s.weekday}:${s.minute}`, s])).values()];
  if (uniq.length > 70) throw new AppError('validation_failed', 'too many slots', { slots: 'max_70' });
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const ch = await tx.channel.findFirst({
      where: { id: channelId, workspaceId: a.workspaceId, deletedAt: null },
    });
    if (!ch) throw new AppError('not_found', 'channel');
    await tx.timeSlot.deleteMany({ where: { channelId } });
    if (uniq.length)
      await tx.timeSlot.createMany({
        data: uniq.map((s) => ({
          tenantId: a.tenantId,
          workspaceId: a.workspaceId,
          channelId,
          weekday: s.weekday,
          minute: s.minute,
          createdBy: a.userId,
        })),
      });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'time_slots.updated',
    entityType: 'channel',
    entityId: channelId,
    data: { slots: uniq.length },
    ...a.meta,
  });
  return listSlots(ctx, a);
}

/** Adds a ready post to the queue: it takes the earliest free slot among its channels. */
export async function addToQueue(ctx: AppContext, a: EActor, postId: string) {
  const at = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const tz = await tzOf(tx, a.workspaceId);
    const p = await tx.masterPost.findFirst({
      where: { id: postId, workspaceId: a.workspaceId, deletedAt: null },
      include: { versions: { select: { channelId: true } } },
    });
    if (!p) throw new AppError('not_found');
    const slots = await tx.timeSlot.findMany({
      where: { channelId: { in: p.versions.map((v) => v.channelId) } },
    });
    if (!slots.length) throw new AppError('validation_failed', 'no time slots', { slots: 'none' });
    const taken = new Set(
      (
        await tx.schedule.findMany({
          where: { active: true, runAt: { gte: ctx.now() }, masterPost: { workspaceId: a.workspaceId } },
          select: { runAt: true },
        })
      ).map((s) => s.runAt.getTime()),
    );
    let cursor = ctx.now();
    for (let i = 0; i < 200; i++) {
      const next = nextSlotFor(slots, tz, cursor);
      if (!next) break;
      const t = new Date(next);
      if (!taken.has(t.getTime())) return t;
      cursor = t;
    }
    throw new AppError('conflict', 'queue is full for the next weeks', { slots: 'full' });
  });
  return schedule(ctx, a, postId, { runAt: at });
}

// ── Best times ───────────────────────────────────────────────────────────────────────────────────────────────────

export async function bestTimeSuggestions(
  ctx: AppContext,
  a: EActor,
  q: { channelId?: string | undefined; platform?: string | undefined },
) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const tz = await tzOf(tx, a.workspaceId);
    const since = new Date(ctx.now().getTime() - 180 * DAY);
    const rows = await tx.$queryRaw<{ published_at: Date; views: number; engagements: number }[]>`
      SELECT pv.published_at,
             coalesce(max(m.value) FILTER (WHERE m.name = 'views'), 0)::float AS views,
             coalesce(max(m.value) FILTER (WHERE m.name = 'engagements'), 0)::float AS engagements
        FROM post_versions pv
        JOIN master_posts mp ON mp.id = pv.master_post_id
        LEFT JOIN metrics m ON m.post_version_id = pv.id
       WHERE mp.workspace_id = ${a.workspaceId}::uuid AND pv.published_at >= ${since}
         AND (${q.channelId ?? null}::uuid IS NULL OR pv.channel_id = ${q.channelId ?? null}::uuid)
         AND (${q.platform ?? null}::text IS NULL OR pv.platform::text = ${q.platform ?? null}::text)
       GROUP BY pv.id, pv.published_at`;
    const results = rows.map((r) => {
      const lp = localParts(r.published_at, tz);
      return { weekday: lp.weekday, hour: lp.hour, views: r.views, engagements: r.engagements };
    });
    return { timezone: tz, posts: results.length, needed: MIN_POSTS, suggestions: bestTimes(results, 7) };
  });
}

// ── Holidays & events ────────────────────────────────────────────────────────────────────────────────────────────

export async function listEvents(ctx: AppContext, a: EActor, year: number) {
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.calendarEvent.findMany({
      where: {
        date: { gte: dateOnly(`${year}-01-01`), lte: dateOnly(`${year}-12-31`) },
        OR: [
          { tenantId: null, country: 'CM' },
          { tenantId: a.tenantId, OR: [{ workspaceId: null }, { workspaceId: a.workspaceId }] },
        ],
      },
      orderBy: { date: 'asc' },
    }),
  );
  const own = new Set(rows.filter((e) => e.tenantId).map((e) => e.nameEn));
  return rows
    .filter((e) => e.tenantId || !own.has(e.nameEn))
    .map((e) => ({
      id: e.id,
      date: isoDay(e.date),
      nameEn: e.nameEn,
      nameFr: e.nameFr,
      kind: e.kind,
      estimated: e.estimated,
      shared: !e.tenantId,
      confirmedAt: e.confirmedAt,
      workspaceOnly: !!e.workspaceId,
    }));
}

export async function addEvent(
  ctx: AppContext,
  a: EActor,
  p: {
    date: string;
    nameEn: string;
    nameFr?: string | undefined;
    kind: 'event' | 'holiday' | 'observance';
    workspaceOnly?: boolean | undefined;
  },
) {
  must(a, 'campaign:manage');
  const e = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.calendarEvent.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: p.workspaceOnly === false ? null : a.workspaceId,
        country: 'CM',
        date: dateOnly(p.date),
        nameEn: p.nameEn,
        nameFr: p.nameFr ?? p.nameEn,
        kind: p.kind,
        createdBy: a.userId,
      },
    }),
  );
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'calendar_event.created',
    entityType: 'calendar_event',
    entityId: e.id,
    ...a.meta,
  });
  return { id: e.id };
}

/**
 * Confirms an estimated holiday (Islamic holidays move with the moon and are fixed by decree each year). The shared row
 * is read-only, so the confirmation is the organisation's own row, optionally on the decreed date.
 */
export async function confirmHoliday(ctx: AppContext, a: EActor, id: string, date?: string) {
  if (!allowed(a, 'workspace:manage')) throw new AppError('forbidden');
  const res = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const e = await tx.calendarEvent.findFirst({ where: { id } });
    if (!e) throw new AppError('not_found');
    const day = date ? dateOnly(date) : e.date;
    if (Math.abs(day.getTime() - e.date.getTime()) > 5 * DAY)
      throw new AppError('validation_failed', 'date too far from estimate', { date: 'too_far' });
    if (e.tenantId)
      return tx.calendarEvent.update({
        where: { id },
        data: { date: day, estimated: false, confirmedBy: a.userId, confirmedAt: ctx.now() },
      });
    return tx.calendarEvent.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: null,
        country: e.country,
        date: day,
        nameEn: e.nameEn,
        nameFr: e.nameFr,
        kind: e.kind,
        estimated: false,
        confirmedBy: a.userId,
        confirmedAt: ctx.now(),
        createdBy: a.userId,
      },
    });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'holiday.confirmed',
    entityType: 'calendar_event',
    entityId: res.id,
    data: { date: isoDay(res.date) },
    ...a.meta,
  });
  return { id: res.id, date: isoDay(res.date) };
}

export async function deleteEvent(ctx: AppContext, a: EActor, id: string) {
  must(a, 'campaign:manage');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const e = await tx.calendarEvent.findFirst({ where: { id, tenantId: a.tenantId } });
    if (!e) throw new AppError('not_found');
    await tx.calendarEvent.delete({ where: { id } });
  });
}

// ── Recurring posts ──────────────────────────────────────────────────────────────────────────────────────────────

export async function listRecurring(ctx: AppContext, a: EActor) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const rows = await tx.recurringPost.findMany({
      where: { workspaceId: a.workspaceId },
      orderBy: { createdAt: 'asc' },
    });
    const posts = rows.length
      ? await tx.masterPost.findMany({
          where: { id: { in: rows.map((r) => r.masterPostId) } },
          select: { id: true, title: true, body: true },
        })
      : [];
    return rows.map((r) => {
      const p = posts.find((x) => x.id === r.masterPostId);
      const rule = r.rule as unknown as RecurrenceRule;
      return {
        id: r.id,
        postId: r.masterPostId,
        postTitle: p ? (p.title ?? p.body.slice(0, 80)) : '',
        rule,
        active: r.active,
        runs: r.runs,
        lastRunAt: r.lastRunAt,
        nextRunAt: r.nextRunAt,
        upcoming: r.active ? upcomingRuns(rule, ctx.now(), 5, r.runs).map((d) => d.toISOString()) : [],
      };
    });
  });
}

function checkRule(rule: RecurrenceRule) {
  const errs = validateRule(rule);
  if (errs.length)
    throw new AppError(
      'validation_failed',
      'rule invalid',
      Object.fromEntries(errs.map((e) => [e, 'invalid'])),
    );
}

export async function saveRecurring(
  ctx: AppContext,
  a: EActor,
  id: string | null,
  p: { postId?: string | undefined; rule: RecurrenceRule; active?: boolean | undefined },
) {
  must(a, 'post:publish');
  checkRule(p.rule);
  const r = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const tz = p.rule.tz ?? (await tzOf(tx, a.workspaceId));
    const rule = { ...p.rule, tz };
    if (!id) {
      const post = await tx.masterPost.findFirst({
        where: { id: p.postId ?? '', workspaceId: a.workspaceId, deletedAt: null },
      });
      if (!post) throw new AppError('not_found', 'post');
      if ((await tx.recurringPost.count({ where: { workspaceId: a.workspaceId, active: true } })) >= 50)
        throw new AppError('validation_failed', 'too many recurring posts', { rule: 'max_50' });
      return tx.recurringPost.create({
        data: {
          tenantId: a.tenantId,
          workspaceId: a.workspaceId,
          masterPostId: post.id,
          rule: rule as object,
          nextRunAt: nextRun(rule, ctx.now(), 0),
          createdBy: a.userId,
        },
      });
    }
    const cur = await tx.recurringPost.findFirst({ where: { id, workspaceId: a.workspaceId } });
    if (!cur) throw new AppError('not_found');
    const active = p.active ?? cur.active;
    return tx.recurringPost.update({
      where: { id },
      data: { rule: rule as object, active, nextRunAt: active ? nextRun(rule, ctx.now(), cur.runs) : null },
    });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: id ? 'recurring.updated' : 'recurring.created',
    entityType: 'recurring_post',
    entityId: r.id,
    data: { freq: p.rule.freq, active: r.active },
    ...a.meta,
  });
  return (await listRecurring(ctx, a)).find((x) => x.id === r.id)!;
}

export async function deleteRecurring(ctx: AppContext, a: EActor, id: string) {
  must(a, 'post:publish');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const cur = await tx.recurringPost.findFirst({ where: { id, workspaceId: a.workspaceId } });
    if (!cur) throw new AppError('not_found');
    await tx.recurringPost.delete({ where: { id } });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'recurring.deleted',
    entityType: 'recurring_post',
    entityId: id,
    ...a.meta,
  });
}
