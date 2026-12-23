/**
 * Campaigns (3.4): list and builder, content plan, A/B variants, Boost & Paid Ads (two-person approval, Meta only,
 * sandbox until real spend is switched on) and results. Workspace-scoped through RLS.
 */
import { AppError } from '@md/core';
import { withTenant, type TenantTx } from '@md/db';
import {
  type BOOST_OBJECTIVES,
  BoostError,
  boostTransition,
  expectedSpend,
  postRows,
  postTotals,
  validateBoost,
  type BoostAction,
  type BoostStatus,
} from '@md/engage';
import type { AppContext } from '../context.js';
import { audit } from './audit.js';
import {
  allowed,
  big,
  dateOnly,
  isoDay,
  memberNames,
  membersWith,
  must,
  window,
  type EActor,
} from './engage-common.js';
import { notifyMany } from './notify.js';

export const GOALS = ['awareness', 'traffic', 'leads', 'sales', 'engagement'] as const;
export const STATUSES = ['planning', 'active', 'paused', 'completed', 'archived'] as const;

export interface CampaignInput {
  name?: string | undefined;
  goal?: (typeof GOALS)[number] | undefined;
  status?: (typeof STATUSES)[number] | undefined;
  startDate?: string | undefined;
  endDate?: string | undefined;
  budgetMinor?: number | undefined;
  currency?: string | undefined;
  description?: string | undefined;
  offerCode?: string | undefined;
  channels?: string[] | undefined;
  kpis?: Record<string, number> | undefined;
  audience?: Record<string, unknown> | undefined;
}

async function find(tx: TenantTx, a: EActor, id: string) {
  const c = await tx.campaign.findFirst({ where: { id, workspaceId: a.workspaceId, deletedAt: null } });
  if (!c) throw new AppError('not_found');
  return c;
}

type Row = Awaited<ReturnType<typeof find>>;

function out(c: Row, extra: { posts?: number; published?: number; spentMinor?: number } = {}) {
  return {
    id: c.id,
    name: c.name,
    goal: c.goal,
    status: c.status,
    startDate: isoDay(c.startDate),
    endDate: isoDay(c.endDate),
    budgetMinor: big(c.budgetMinor),
    currency: c.currency,
    description: c.description,
    offerCode: c.offerCode,
    channels: c.channels,
    kpis: (c.kpis ?? {}) as Record<string, number>,
    audience: (c.audience ?? {}) as Record<string, unknown>,
    ownerId: c.ownerId,
    posts: extra.posts ?? 0,
    published: extra.published ?? 0,
    spentMinor: extra.spentMinor ?? 0,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

export async function listCampaigns(
  ctx: AppContext,
  a: EActor,
  q: { status?: string | undefined; q?: string | undefined },
) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const rows = await tx.campaign.findMany({
      where: {
        workspaceId: a.workspaceId,
        deletedAt: null,
        ...(q.status ? { status: q.status as (typeof STATUSES)[number] } : { status: { not: 'archived' } }),
        ...(q.q ? { name: { contains: q.q, mode: 'insensitive' as const } } : {}),
      },
      orderBy: [{ startDate: 'desc' }, { name: 'asc' }],
      take: 200,
    });
    const ids = rows.map((r) => r.id);
    const counts = ids.length
      ? await tx.masterPost.groupBy({
          by: ['campaignId', 'status'],
          where: { campaignId: { in: ids }, deletedAt: null },
          _count: true,
        })
      : [];
    const spend = ids.length
      ? await tx.adSpendEntry.groupBy({
          by: ['campaignId'],
          where: { campaignId: { in: ids } },
          _sum: { amountMinor: true },
        })
      : [];
    return rows.map((c) =>
      out(c, {
        posts: counts.filter((x) => x.campaignId === c.id).reduce((n, x) => n + x._count, 0),
        published: counts
          .filter((x) => x.campaignId === c.id && x.status === 'published')
          .reduce((n, x) => n + x._count, 0),
        spentMinor: big(spend.find((s) => s.campaignId === c.id)?._sum.amountMinor),
      }),
    );
  });
}

function checkDates(start: string, end: string) {
  if (end < start) throw new AppError('validation_failed', 'end before start', { endDate: 'before_start' });
}

export async function createCampaign(
  ctx: AppContext,
  a: EActor,
  p: CampaignInput & { name: string; goal: (typeof GOALS)[number]; startDate: string; endDate: string },
) {
  must(a, 'campaign:manage');
  checkDates(p.startDate, p.endDate);
  const c = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.campaign.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: a.workspaceId,
        name: p.name,
        goal: p.goal,
        startDate: dateOnly(p.startDate),
        endDate: dateOnly(p.endDate),
        budgetMinor: BigInt(p.budgetMinor ?? 0),
        currency: p.currency ?? 'XAF',
        description: p.description ?? null,
        offerCode: p.offerCode ?? null,
        channels: p.channels ?? [],
        kpis: (p.kpis ?? {}) as object,
        audience: (p.audience ?? {}) as object,
        ownerId: a.userId,
        createdBy: a.userId,
      },
    }),
  );
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'campaign.created',
    entityType: 'campaign',
    entityId: c.id,
    ...a.meta,
  });
  return out(c);
}

export async function updateCampaign(ctx: AppContext, a: EActor, id: string, p: CampaignInput) {
  must(a, 'campaign:manage');
  const c = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const cur = await find(tx, a, id);
    checkDates(p.startDate ?? isoDay(cur.startDate), p.endDate ?? isoDay(cur.endDate));
    return tx.campaign.update({
      where: { id },
      data: {
        ...(p.name !== undefined ? { name: p.name } : {}),
        ...(p.goal ? { goal: p.goal } : {}),
        ...(p.status ? { status: p.status } : {}),
        ...(p.startDate ? { startDate: dateOnly(p.startDate) } : {}),
        ...(p.endDate ? { endDate: dateOnly(p.endDate) } : {}),
        ...(p.budgetMinor !== undefined ? { budgetMinor: BigInt(p.budgetMinor) } : {}),
        ...(p.currency ? { currency: p.currency } : {}),
        ...(p.description !== undefined ? { description: p.description } : {}),
        ...(p.offerCode !== undefined ? { offerCode: p.offerCode } : {}),
        ...(p.channels ? { channels: p.channels } : {}),
        ...(p.kpis ? { kpis: p.kpis as object } : {}),
        ...(p.audience ? { audience: p.audience as object } : {}),
      },
    });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'campaign.updated',
    entityType: 'campaign',
    entityId: id,
    data: { fields: Object.keys(p) },
    ...a.meta,
  });
  return out(c);
}

export async function getCampaign(ctx: AppContext, a: EActor, id: string) {
  const list = await listCampaigns(ctx, a, { status: undefined });
  const hit = list.find((c) => c.id === id);
  if (hit) return hit;
  return withTenant(ctx.db, a.tenantId, async (tx) => out(await find(tx, a, id)));
}

/** Content plan: the campaign's posts with their channels, status and schedule. */
export async function contentPlan(ctx: AppContext, a: EActor, id: string) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    await find(tx, a, id);
    const posts = await tx.masterPost.findMany({
      where: { campaignId: id, deletedAt: null },
      include: {
        versions: { select: { id: true, platform: true, status: true, externalUrl: true } },
        schedules: { where: { active: true }, take: 1 },
      },
      orderBy: { createdAt: 'asc' },
    });
    return posts.map((p) => ({
      id: p.id,
      title: p.title ?? p.body.slice(0, 80),
      status: p.status,
      platforms: p.versions.map((v) => v.platform),
      versions: p.versions,
      runAt: p.schedules[0]?.runAt ?? null,
      updatedAt: p.updatedAt,
    }));
  });
}

/** Adds existing posts to (or removes them from) a campaign. */
export async function setPlanPosts(ctx: AppContext, a: EActor, id: string, add: string[], remove: string[]) {
  must(a, 'campaign:manage');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    await find(tx, a, id);
    if (add.length)
      await tx.masterPost.updateMany({
        where: { id: { in: add }, workspaceId: a.workspaceId, deletedAt: null },
        data: { campaignId: id },
      });
    if (remove.length)
      await tx.masterPost.updateMany({
        where: { id: { in: remove }, campaignId: id },
        data: { campaignId: null },
      });
  });
  return contentPlan(ctx, a, id);
}

// ── A/B variants ─────────────────────────────────────────────────────────────────────────────────────────────────

export async function listVariants(ctx: AppContext, a: EActor, campaignId: string) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    await find(tx, a, campaignId);
    const vs = await tx.campaignVariant.findMany({ where: { campaignId }, orderBy: { createdAt: 'asc' } });
    const postIds = vs.map((v) => v.masterPostId).filter((x): x is string => !!x);
    const rows = postIds.length
      ? await tx.$queryRaw<{ master_post_id: string; name: string; value: number }[]>`
          SELECT pv.master_post_id, m.name, max(m.value)::float AS value
            FROM metrics m JOIN post_versions pv ON pv.id = m.post_version_id
           WHERE pv.master_post_id = ANY(${postIds}::uuid[]) GROUP BY pv.id, pv.master_post_id, m.name`
      : [];
    const stats = (pid: string | null) => {
      const r = rows.filter((x) => x.master_post_id === pid);
      const v = r.filter((x) => x.name === 'views').reduce((s, x) => s + x.value, 0);
      const e = r.filter((x) => x.name === 'engagements').reduce((s, x) => s + x.value, 0);
      const c = r.filter((x) => x.name === 'clicks').reduce((s, x) => s + x.value, 0);
      return { views: v, engagements: e, clicks: c, rate: v > 0 ? e / v : null };
    };
    return vs.map((v) => ({
      id: v.id,
      name: v.name,
      masterPostId: v.masterPostId,
      isWinner: v.isWinner,
      stats: stats(v.masterPostId),
    }));
  });
}

export async function addVariant(
  ctx: AppContext,
  a: EActor,
  campaignId: string,
  p: { name: string; masterPostId?: string | undefined },
) {
  must(a, 'campaign:manage');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    await find(tx, a, campaignId);
    if ((await tx.campaignVariant.count({ where: { campaignId } })) >= 5)
      throw new AppError('validation_failed', 'at most 5 variants', { name: 'too_many' });
    if (p.masterPostId) {
      const post = await tx.masterPost.findFirst({
        where: { id: p.masterPostId, workspaceId: a.workspaceId, deletedAt: null },
      });
      if (!post) throw new AppError('not_found', 'post');
      await tx.masterPost.update({ where: { id: post.id }, data: { campaignId } });
    }
    await tx.campaignVariant.create({
      data: {
        tenantId: a.tenantId,
        campaignId,
        name: p.name,
        masterPostId: p.masterPostId ?? null,
        createdBy: a.userId,
      },
    });
  });
  return listVariants(ctx, a, campaignId);
}

/** Declares the winner. A winner needs at least 100 views on every variant so chance does not decide. */
export async function pickWinner(
  ctx: AppContext,
  a: EActor,
  campaignId: string,
  variantId: string,
  force = false,
) {
  must(a, 'campaign:manage');
  const vs = await listVariants(ctx, a, campaignId);
  if (!vs.some((v) => v.id === variantId)) throw new AppError('not_found');
  if (!force && vs.some((v) => v.stats.views < 100))
    throw new AppError('validation_failed', 'not enough data', { variant: 'not_enough_views' });
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    await tx.campaignVariant.updateMany({ where: { campaignId }, data: { isWinner: false } });
    await tx.campaignVariant.update({ where: { id: variantId }, data: { isWinner: true } });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'campaign.variant_winner',
    entityType: 'campaign',
    entityId: campaignId,
    data: { variantId, force },
    ...a.meta,
  });
  return listVariants(ctx, a, campaignId);
}

// ── Boost & Paid Ads ─────────────────────────────────────────────────────────────────────────────────────────────

export interface BoostInput {
  postVersionId: string;
  campaignId?: string | undefined;
  objective: (typeof BOOST_OBJECTIVES)[number];
  budgetMinor: number;
  currency: string;
  startAt: Date;
  endAt: Date;
  audience: {
    countries?: string[] | undefined;
    cities?: string[] | undefined;
    ageMin?: number | undefined;
    ageMax?: number | undefined;
    interests?: string[] | undefined;
  };
}

type BoostRow = Awaited<ReturnType<TenantTx['adBoost']['findFirstOrThrow']>>;

function boostOut(b: BoostRow, now: Date, names: Map<string, string>) {
  return {
    id: b.id,
    campaignId: b.campaignId,
    postVersionId: b.postVersionId,
    channelId: b.channelId,
    objective: b.objective,
    budgetMinor: big(b.budgetMinor),
    currency: b.currency,
    startAt: b.startAt,
    endAt: b.endAt,
    audience: b.audience as Record<string, unknown>,
    status: b.status as BoostStatus,
    requestedBy: b.requestedBy,
    requestedByName: names.get(b.requestedBy) ?? null,
    requestedAt: b.requestedAt,
    approvedBy: b.approvedBy,
    approvedByName: b.approvedBy ? (names.get(b.approvedBy) ?? null) : null,
    approvedAt: b.approvedAt,
    decisionNote: b.decisionNote,
    spendMinor: big(b.spendMinor),
    expectedMinor: ['running', 'paused', 'completed'].includes(b.status)
      ? expectedSpend({ budgetMinor: big(b.budgetMinor), startAt: b.startAt, endAt: b.endAt }, now)
      : 0,
    results: b.results as Record<string, number>,
    sandbox: (b.external as { sandbox?: boolean }).sandbox ?? true,
    error: b.error,
    createdAt: b.createdAt,
  };
}

const userNames = (ctx: AppContext, tenantId: string, ids: (string | null)[]) =>
  memberNames(ctx, tenantId, ids);

export async function listBoosts(
  ctx: AppContext,
  a: EActor,
  q: { campaignId?: string | undefined; status?: string | undefined },
) {
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.adBoost.findMany({
      where: {
        workspaceId: a.workspaceId,
        ...(q.campaignId ? { campaignId: q.campaignId } : {}),
        ...(q.status ? { status: q.status as BoostStatus } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    }),
  );
  const names = await userNames(
    ctx,
    a.tenantId,
    rows.flatMap((r) => [r.requestedBy, r.approvedBy]),
  );
  return rows.map((r) => boostOut(r, ctx.now(), names));
}

function boostErrors(input: BoostInput, now: Date) {
  const errs = validateBoost(
    {
      ...input,
      audience: {
        ...(input.audience.countries ? { countries: input.audience.countries } : {}),
        ...(input.audience.ageMin !== undefined ? { ageMin: input.audience.ageMin } : {}),
        ...(input.audience.ageMax !== undefined ? { ageMax: input.audience.ageMax } : {}),
      },
    },
    now,
  );
  if (errs.length)
    throw new AppError(
      'validation_failed',
      'boost invalid',
      Object.fromEntries(errs.map((e) => [e, 'invalid'])),
    );
}

export async function createBoost(ctx: AppContext, a: EActor, input: BoostInput) {
  must(a, 'boost:request');
  boostErrors(input, ctx.now());
  const b = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const v = await tx.postVersion.findFirst({
      where: { id: input.postVersionId, masterPost: { workspaceId: a.workspaceId, deletedAt: null } },
    });
    if (!v) throw new AppError('not_found', 'post version');
    if (!['facebook', 'instagram'].includes(v.platform))
      throw new AppError('validation_failed', 'boost is Meta only', { postVersionId: 'meta_only' });
    if (v.status !== 'published' || !v.externalId)
      throw new AppError('validation_failed', 'post not published', { postVersionId: 'not_published' });
    if (input.campaignId) await find(tx, a, input.campaignId);
    return tx.adBoost.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: a.workspaceId,
        campaignId: input.campaignId ?? null,
        postVersionId: v.id,
        channelId: v.channelId,
        objective: input.objective,
        budgetMinor: BigInt(input.budgetMinor),
        currency: input.currency,
        startAt: input.startAt,
        endAt: input.endAt,
        audience: input.audience as object,
        requestedBy: a.userId,
        external: { sandbox: ctx.config.ADS_MODE !== 'live', objectStoryId: v.externalId },
      },
    });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'boost.created',
    entityType: 'ad_boost',
    entityId: b.id,
    data: { budgetMinor: input.budgetMinor, currency: input.currency },
    ...a.meta,
  });
  return boostOut(b, ctx.now(), await userNames(ctx, a.tenantId, [a.userId]));
}

/** Submit, approve, reject, pause, resume or cancel. Approve/reject are refused for the requester (two-person rule). */
export async function actOnBoost(
  ctx: AppContext,
  a: EActor,
  id: string,
  action: Exclude<BoostAction, 'launch' | 'complete' | 'fail' | 'edit'>,
  note?: string,
) {
  const now = ctx.now();
  const res = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const b = await tx.adBoost.findFirst({ where: { id, workspaceId: a.workspaceId } });
    if (!b) throw new AppError('not_found');
    if (action === 'submit') must(a, 'boost:request');
    if (action === 'pause' || action === 'resume' || action === 'cancel')
      must(a, b.requestedBy === a.userId ? 'boost:request' : 'boost:approve');
    let next: BoostStatus;
    try {
      next = boostTransition(
        b.status as BoostStatus,
        action,
        { id: a.userId, canApprove: allowed(a, 'boost:approve') },
        b.requestedBy,
      );
    } catch (e) {
      if (e instanceof BoostError)
        throw new AppError(e.code === 'not_allowed' ? 'conflict' : 'forbidden', e.message, { boost: e.code });
      throw e;
    }
    if (action === 'submit')
      boostErrors(
        {
          ...b,
          budgetMinor: big(b.budgetMinor),
          objective: b.objective as BoostInput['objective'],
          audience: b.audience as BoostInput['audience'],
          campaignId: b.campaignId ?? undefined,
        },
        now,
      );
    const updated = await tx.adBoost.update({
      where: { id },
      data: {
        status: next,
        ...(action === 'submit' ? { requestedAt: now } : {}),
        ...(action === 'approve' || action === 'reject'
          ? { approvedBy: a.userId, approvedAt: now, decisionNote: note ?? null }
          : {}),
      },
    });
    return { b: updated, requester: b.requestedBy };
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: `boost.${action}`,
    entityType: 'ad_boost',
    entityId: id,
    data: { status: res.b.status, ...(note ? { note } : {}) },
    ...a.meta,
  });
  if (action === 'submit') await notifyApprovers(ctx, a, id);
  if (action === 'approve' || action === 'reject')
    await notifyMany(ctx, a.tenantId, [res.requester], {
      event: `boost.${action === 'approve' ? 'approved' : 'rejected'}`,
      severity: action === 'approve' ? 'info' : 'warning',
      title: action === 'approve' ? 'Boost approved' : 'Boost not approved',
      body: note ?? '',
      link: '/campaigns/boost-paid-ads',
      workspaceId: a.workspaceId,
    });
  return boostOut(res.b, now, await userNames(ctx, a.tenantId, [res.b.requestedBy, res.b.approvedBy]));
}

async function notifyApprovers(ctx: AppContext, a: EActor, boostId: string) {
  const ids = await membersWith(ctx, a.tenantId, a.workspaceId, 'boost:approve', a.userId);
  await notifyMany(ctx, a.tenantId, ids, {
    event: 'boost.pending',
    severity: 'warning',
    title: 'Ad spend waiting for approval',
    body: 'A boost needs a second person to approve it.',
    link: `/campaigns/boost-paid-ads?boost=${boostId}`,
    workspaceId: a.workspaceId,
  });
}

// ── Results ──────────────────────────────────────────────────────────────────────────────────────────────────────

export async function campaignResults(ctx: AppContext, a: EActor, id: string) {
  const c = await getCampaign(ctx, a, id);
  const today = isoDay(ctx.now());
  const w = window(
    c.startDate,
    c.endDate < today ? c.endDate : today < c.startDate ? c.startDate : today,
    ctx.now(),
  );
  const posts = await withTenant(ctx.db, a.tenantId, (tx) =>
    postRows(tx, a.workspaceId, w.from, w.to, { campaignId: id, limit: 500 }),
  );
  const t = postTotals(posts);
  return {
    campaign: c,
    window: w,
    totals: t,
    kpis: Object.entries(c.kpis).map(([k, target]) => {
      const actual =
        k === 'views'
          ? t.views
          : k === 'engagements'
            ? t.engagements
            : k === 'clicks'
              ? t.clicks
              : k === 'posts'
                ? posts.length
                : 0;
      return { key: k, target, actual, progress: target > 0 ? Math.min(1, actual / target) : null };
    }),
    byPlatform: [...new Set(posts.map((p) => p.platform))].map((pl) => ({
      platform: pl,
      ...postTotals(posts.filter((p) => p.platform === pl)),
    })),
    posts: posts.slice(0, 50),
    budget: { budgetMinor: c.budgetMinor, spentMinor: c.spentMinor, currency: c.currency },
  };
}

// ── Campaign Pulse (Dashboard) ───────────────────────────────────────────────────────────────────────────────────

/** Active campaigns at a glance: time elapsed, posts out vs planned, KPI progress, spend, boosts waiting. */
export async function campaignPulse(ctx: AppContext, a: EActor) {
  must(a, 'campaign:view');
  const now = ctx.now();
  const today = isoDay(now);
  const list = (await listCampaigns(ctx, a, { status: 'active' })).filter((c) => c.endDate >= today);
  const waiting = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.adBoost.groupBy({
      by: ['campaignId'],
      where: { workspaceId: a.workspaceId, status: 'pending_approval' },
      _count: true,
    }),
  );
  const upcoming = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.schedule.findMany({
      where: {
        active: true,
        runAt: { gte: now, lt: new Date(now.getTime() + 7 * 86_400_000) },
        masterPost: { workspaceId: a.workspaceId, deletedAt: null, campaignId: { not: null } },
      },
      select: { runAt: true, masterPost: { select: { campaignId: true } } },
    }),
  );
  const out = [];
  for (const c of list.slice(0, 12)) {
    const r = await campaignResults(ctx, a, c.id);
    const total = Math.max(
      1,
      (dateOnly(c.endDate).getTime() - dateOnly(c.startDate).getTime()) / 86_400_000 + 1,
    );
    const elapsed = Math.min(
      total,
      Math.max(0, (dateOnly(today).getTime() - dateOnly(c.startDate).getTime()) / 86_400_000 + 1),
    );
    const next = upcoming
      .filter((u) => u.masterPost.campaignId === c.id)
      .sort((x, y) => x.runAt.getTime() - y.runAt.getTime())[0];
    out.push({
      id: c.id,
      name: c.name,
      goal: c.goal,
      startDate: c.startDate,
      endDate: c.endDate,
      timeElapsed: elapsed / total,
      posts: c.posts,
      published: c.published,
      views: r.totals.views,
      engagements: r.totals.engagements,
      engagementRate: r.totals.engagementRate,
      kpis: r.kpis,
      budgetMinor: c.budgetMinor,
      spentMinor: c.spentMinor,
      currency: c.currency,
      boostsWaiting: waiting.find((w) => w.campaignId === c.id)?._count ?? 0,
      nextPostAt: next?.runAt ?? null,
      // behind: less than 80% of the posts expected by now are out
      behind: c.posts > 0 && c.published / c.posts < (elapsed / total) * 0.8,
    });
  }
  return { campaigns: out, active: list.length };
}
