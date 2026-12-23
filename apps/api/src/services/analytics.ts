/**
 * Analytics & Reports (3.4): overview with period comparison, by platform, by campaign, post performance, audience
 * growth, competitors (public counts entered by the team) and the report builder with scheduled reports. Report
 * files are made by the worker; CSV for one table is returned straight away.
 */
import { AppError } from '@md/core';
import { withTenant } from '@md/db';
import {
  accountRows,
  buildReportModel,
  byPlatform,
  change,
  nextRun,
  postRows,
  postTotals,
  previousPeriod,
  REPORT_SECTIONS,
  series,
  spendByCampaign,
  tableCsv,
  totals,
  validateRule,
  type RecurrenceRule,
  type ReportDefinition,
  type ReportTable,
} from '@md/engage';
import type { AppContext } from '../context.js';
import { audit } from './audit.js';
import { big, dateOnly, isoDay, must, window, type EActor } from './engage-common.js';

export interface Period {
  from?: string | undefined;
  to?: string | undefined;
  channelId?: string | undefined;
}

/**
 * The overview is the busiest analytics screen and its numbers change only when insights are synced (every 15
 * minutes) or a post is published, so each API process keeps a result for 60 seconds per workspace and period. The
 * permission check always runs first; the key includes the organisation and workspace, so no one sees another
 * workspace's numbers.
 */
const OVERVIEW_TTL_MS = 60_000;
const overviewCache = new Map<string, { at: number; value: unknown }>();

export async function overview(ctx: AppContext, a: EActor, q: Period) {
  must(a, 'analytics:view');
  const w = window(q.from, q.to, ctx.now());
  const key = `${a.tenantId}:${a.workspaceId}:${w.from}:${w.to}:${q.channelId ?? ''}`;
  const now = ctx.now().getTime();
  const hit = overviewCache.get(key);
  if (hit && now - hit.at < OVERVIEW_TTL_MS) return hit.value as Awaited<ReturnType<typeof computeOverview>>;
  const value = await computeOverview(ctx, a, q, w);
  if (overviewCache.size >= 1000) overviewCache.delete(overviewCache.keys().next().value!);
  overviewCache.set(key, { at: now, value });
  return value;
}

/** Forgets cached overviews (tests, and after an insights sync in the same process). */
export function clearOverviewCache(): void {
  overviewCache.clear();
}

async function computeOverview(ctx: AppContext, a: EActor, q: Period, w: ReturnType<typeof window>) {
  const prev = previousPeriod(w.from, w.to);
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const [cur, before, posts] = await Promise.all([
      accountRows(tx, a.workspaceId, w.from, w.to, q.channelId),
      accountRows(tx, a.workspaceId, prev.from, prev.to, q.channelId),
      postRows(tx, a.workspaceId, w.from, w.to, { limit: 5 }),
    ]);
    const t = totals(cur);
    const b = totals(before);
    return {
      window: w,
      previous: prev,
      totals: t,
      changes: {
        views: change(t.views, b.views),
        engagements: change(t.engagements, b.engagements),
        clicks: change(t.clicks, b.clicks),
        followersGained: change(t.followersGained, b.followersGained),
      },
      series: {
        views: series(cur, 'views', w.from, w.to),
        engagements: series(cur, 'engagements', w.from, w.to),
        followers: series(cur, 'followers', w.from, w.to),
      },
      topPosts: posts,
      hasData: cur.length > 0,
    };
  });
}

export async function platforms(ctx: AppContext, a: EActor, q: Period) {
  must(a, 'analytics:view');
  const w = window(q.from, q.to, ctx.now());
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const rows = await accountRows(tx, a.workspaceId, w.from, w.to);
    const channels = await tx.channel.findMany({
      where: { workspaceId: a.workspaceId, deletedAt: null },
      select: { id: true, name: true, platform: true, health: true },
    });
    const perChannel = await Promise.all(
      channels.map(async (c) => ({
        ...c,
        totals: totals(await accountRows(tx, a.workspaceId, w.from, w.to, c.id)),
      })),
    );
    return { window: w, platforms: byPlatform(rows), channels: perChannel };
  });
}

export async function campaignsReport(ctx: AppContext, a: EActor, q: Period) {
  must(a, 'analytics:view');
  const w = window(q.from, q.to, ctx.now());
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const posts = await postRows(tx, a.workspaceId, w.from, w.to, { limit: 1000 });
    const spend = await spendByCampaign(tx, a.workspaceId, w.from, w.to);
    const ids = [...new Set(posts.map((p) => p.campaignId).filter((x): x is string => !!x))];
    const camps = await tx.campaign.findMany({
      where: {
        workspaceId: a.workspaceId,
        OR: [{ id: { in: ids } }, { startDate: { lte: dateOnly(w.to) }, endDate: { gte: dateOnly(w.from) } }],
        deletedAt: null,
      },
    });
    return {
      window: w,
      campaigns: camps.map((c) => {
        const ps = posts.filter((p) => p.campaignId === c.id);
        const t = postTotals(ps);
        const spent = spend
          .filter((s) => s.campaign_id === c.id && s.currency === c.currency)
          .reduce((n, s) => n + s.amount, 0);
        return {
          id: c.id,
          name: c.name,
          goal: c.goal,
          status: c.status,
          posts: ps.length,
          ...t,
          spentMinor: spent,
          budgetMinor: big(c.budgetMinor),
          currency: c.currency,
          costPerEngagementMinor: t.engagements > 0 && spent > 0 ? Math.round(spent / t.engagements) : null,
        };
      }),
      unassigned: postTotals(posts.filter((p) => !p.campaignId)),
    };
  });
}

export async function postPerformance(
  ctx: AppContext,
  a: EActor,
  q: Period & {
    platform?: string | undefined;
    campaignId?: string | undefined;
    sort?: 'views' | 'engagements' | 'rate' | 'recent' | undefined;
  },
) {
  must(a, 'analytics:view');
  const w = window(q.from, q.to, ctx.now());
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    postRows(tx, a.workspaceId, w.from, w.to, { platform: q.platform, campaignId: q.campaignId, limit: 500 }),
  );
  const sorted = [...rows].sort((x, y) =>
    q.sort === 'engagements'
      ? y.engagements - x.engagements
      : q.sort === 'rate'
        ? (y.rate ?? -1) - (x.rate ?? -1)
        : q.sort === 'recent'
          ? y.publishedAt.getTime() - x.publishedAt.getTime()
          : y.views - x.views,
  );
  return { window: w, posts: sorted, totals: postTotals(rows) };
}

export async function audience(ctx: AppContext, a: EActor, q: Period) {
  must(a, 'analytics:view');
  const w = window(q.from, q.to, ctx.now());
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const channels = await tx.channel.findMany({
      where: { workspaceId: a.workspaceId, deletedAt: null },
      select: { id: true, name: true, platform: true },
    });
    const rows = await accountRows(tx, a.workspaceId, w.from, w.to);
    const contacts = await tx.contact.groupBy({
      by: ['locale'],
      where: { workspaceId: a.workspaceId, deletedAt: null },
      _count: true,
    });
    const regions = await tx.contact.groupBy({
      by: ['region'],
      where: { workspaceId: a.workspaceId, deletedAt: null },
      _count: true,
    });
    return {
      window: w,
      followersGained: totals(rows).followersGained,
      growth: series(rows, 'followers', w.from, w.to),
      byChannel: await Promise.all(
        channels.map(async (c) => ({
          ...c,
          gained: totals(await accountRows(tx, a.workspaceId, w.from, w.to, c.id)).followersGained,
        })),
      ),
      // Platforms only share age/gender/city breakdowns above their privacy thresholds; we show what the inbox and
      // consented contact lists tell us instead (language and region).
      contactsByLanguage: contacts.map((c) => ({ locale: c.locale, count: c._count })),
      contactsByRegion: regions.map((c) => ({ region: c.region ?? null, count: c._count })),
    };
  });
}

// ── Competitors ──────────────────────────────────────────────────────────────────────────────────────────────────

export interface Snapshot {
  date: string;
  platform: string;
  followers: number;
  posts?: number | undefined;
  note?: string | undefined;
}

export async function listCompetitors(ctx: AppContext, a: EActor) {
  must(a, 'analytics:view');
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.competitor.findMany({
      where: { workspaceId: a.workspaceId, deletedAt: null },
      orderBy: { name: 'asc' },
    }),
  );
  return rows.map((c) => {
    const snaps = (c.snapshots as unknown as Snapshot[]).sort((x, y) => x.date.localeCompare(y.date));
    const latest = new Map<string, Snapshot>();
    for (const s of snaps) latest.set(s.platform, s);
    return {
      id: c.id,
      name: c.name,
      handles: c.handles as Record<string, string>,
      snapshots: snaps,
      latest: [...latest.values()],
      updatedAt: c.updatedAt,
    };
  });
}

export async function saveCompetitor(
  ctx: AppContext,
  a: EActor,
  id: string | null,
  p: { name: string; handles: Record<string, string> },
) {
  must(a, 'report:manage');
  const r = await withTenant(ctx.db, a.tenantId, async (tx) => {
    if (!id) {
      if ((await tx.competitor.count({ where: { workspaceId: a.workspaceId, deletedAt: null } })) >= 20)
        throw new AppError('validation_failed', 'at most 20 competitors', { name: 'too_many' });
      return tx.competitor.create({
        data: {
          tenantId: a.tenantId,
          workspaceId: a.workspaceId,
          name: p.name,
          handles: p.handles,
          createdBy: a.userId,
        },
      });
    }
    const cur = await tx.competitor.findFirst({ where: { id, workspaceId: a.workspaceId, deletedAt: null } });
    if (!cur) throw new AppError('not_found');
    return tx.competitor.update({ where: { id }, data: { name: p.name, handles: p.handles } });
  });
  return { id: r.id };
}

export async function addSnapshot(ctx: AppContext, a: EActor, id: string, s: Snapshot) {
  must(a, 'report:manage');
  if (s.date > isoDay(ctx.now())) throw new AppError('validation_failed', 'future date', { date: 'future' });
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const cur = await tx.competitor.findFirst({ where: { id, workspaceId: a.workspaceId, deletedAt: null } });
    if (!cur) throw new AppError('not_found');
    const snaps = (cur.snapshots as unknown as Snapshot[]).filter(
      (x) => !(x.date === s.date && x.platform === s.platform),
    );
    snaps.push(s);
    await tx.competitor.update({ where: { id }, data: { snapshots: snaps.slice(-400) as object[] } });
  });
  return (await listCompetitors(ctx, a)).find((c) => c.id === id)!;
}

export async function deleteCompetitor(ctx: AppContext, a: EActor, id: string) {
  must(a, 'report:manage');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const cur = await tx.competitor.findFirst({ where: { id, workspaceId: a.workspaceId, deletedAt: null } });
    if (!cur) throw new AppError('not_found');
    await tx.competitor.update({ where: { id }, data: { deletedAt: ctx.now() } });
  });
}

// ── Report builder & scheduled reports ───────────────────────────────────────────────────────────────────────────

export const FORMATS = ['pdf', 'xlsx', 'csv'] as const;
export type Format = (typeof FORMATS)[number];

export interface ReportInput {
  name: string;
  definition: ReportDefinition;
  format: Format;
  locale: 'en' | 'fr';
  recipients: string[];
  schedule?: RecurrenceRule | null | undefined;
}

type ReportDef = ReportDefinition & { schedule?: RecurrenceRule | null };

function checkDefinition(d: ReportDefinition) {
  if (!d.sections.length || d.sections.some((s) => !REPORT_SECTIONS.includes(s)))
    throw new AppError('validation_failed', 'sections', { sections: 'invalid' });
  if (d.period.preset === 'custom' && (!d.period.from || !d.period.to || d.period.to < d.period.from))
    throw new AppError('validation_failed', 'period', { period: 'invalid' });
}

export async function listReports(ctx: AppContext, a: EActor) {
  must(a, 'analytics:view');
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const rows = await tx.report.findMany({
      where: { workspaceId: a.workspaceId, deletedAt: null },
      orderBy: { name: 'asc' },
    });
    const runs = await tx.reportRun.findMany({
      where: { workspaceId: a.workspaceId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return {
      reports: rows.map((r) => {
        const def = r.definition as unknown as ReportDef;
        return {
          id: r.id,
          name: r.name,
          definition: {
            sections: def.sections,
            period: def.period,
            campaignId: def.campaignId,
            platform: def.platform,
          },
          schedule: def.schedule ?? null,
          format: r.format,
          locale: r.locale,
          recipients: r.recipients,
          lastRunAt: r.lastRunAt,
          nextRunAt: r.nextRunAt,
        };
      }),
      runs: runs.map(runOut),
    };
  });
}

function runOut(r: {
  id: string;
  reportId: string | null;
  format: string;
  status: string;
  sizeBytes: number | null;
  trigger: string;
  createdAt: Date;
  finishedAt: Date | null;
  error: unknown;
}) {
  return {
    id: r.id,
    reportId: r.reportId,
    format: r.format,
    status: r.status,
    sizeBytes: r.sizeBytes,
    trigger: r.trigger,
    createdAt: r.createdAt,
    finishedAt: r.finishedAt,
    error: (r.error as { message?: string } | null)?.message ?? null,
  };
}

export async function saveReport(ctx: AppContext, a: EActor, id: string | null, p: ReportInput) {
  must(a, 'report:manage');
  checkDefinition(p.definition);
  if (p.schedule) {
    const errs = validateRule(p.schedule);
    if (errs.length)
      throw new AppError(
        'validation_failed',
        'schedule',
        Object.fromEntries(errs.map((e) => [`schedule.${e}`, 'invalid'])),
      );
    if (p.schedule.freq === 'daily')
      throw new AppError('validation_failed', 'schedule', { 'schedule.freq': 'weekly_or_monthly' });
    if (!p.recipients.length)
      throw new AppError('validation_failed', 'recipients', { recipients: 'required' });
  }
  const def: ReportDef = { ...p.definition, schedule: p.schedule ?? null };
  const nextRunAt = p.schedule ? nextRun(p.schedule, ctx.now(), 0) : null;
  const r = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const data = {
      name: p.name,
      definition: def as object,
      format: p.format,
      locale: p.locale,
      recipients: p.recipients.map((x) => x.toLowerCase()),
      scheduleCron: p.schedule ? p.schedule.freq : null,
      nextRunAt,
    };
    if (!id)
      return tx.report.create({
        data: { ...data, tenantId: a.tenantId, workspaceId: a.workspaceId, createdBy: a.userId },
      });
    const cur = await tx.report.findFirst({ where: { id, workspaceId: a.workspaceId, deletedAt: null } });
    if (!cur) throw new AppError('not_found');
    return tx.report.update({ where: { id }, data });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: id ? 'report.updated' : 'report.created',
    entityType: 'report',
    entityId: r.id,
    data: { scheduled: !!p.schedule, recipients: p.recipients.length },
    ...a.meta,
  });
  return { id: r.id, nextRunAt };
}

export async function deleteReport(ctx: AppContext, a: EActor, id: string) {
  must(a, 'report:manage');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const cur = await tx.report.findFirst({ where: { id, workspaceId: a.workspaceId, deletedAt: null } });
    if (!cur) throw new AppError('not_found');
    await tx.report.update({ where: { id }, data: { deletedAt: ctx.now(), nextRunAt: null } });
  });
}

/** Queues a report file (saved report or one-off definition). The worker builds it and stores it for 30 days. */
export async function runReport(
  ctx: AppContext,
  a: EActor,
  p: {
    reportId?: string | undefined;
    definition?: ReportDefinition | undefined;
    format: Format;
    locale?: 'en' | 'fr' | undefined;
    name?: string | undefined;
  },
) {
  must(a, 'analytics:view');
  if (!p.reportId && !p.definition)
    throw new AppError('validation_failed', 'report', { reportId: 'required' });
  if (p.definition) checkDefinition(p.definition);
  const run = await withTenant(ctx.db, a.tenantId, async (tx) => {
    if (
      p.reportId &&
      !(await tx.report.findFirst({ where: { id: p.reportId, workspaceId: a.workspaceId, deletedAt: null } }))
    )
      throw new AppError('not_found');
    const recent = await tx.reportRun.count({
      where: {
        workspaceId: a.workspaceId,
        createdBy: a.userId,
        createdAt: { gte: new Date(ctx.now().getTime() - 3_600_000) },
      },
    });
    if (recent >= 30) throw new AppError('rate_limited', 'too many report files this hour');
    return tx.reportRun.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: a.workspaceId,
        reportId: p.reportId ?? null,
        format: p.format,
        trigger: 'manual',
        createdBy: a.userId,
        ...(p.definition
          ? { definition: p.definition as object, name: p.name ?? null, locale: p.locale ?? 'en' }
          : {}),
      },
    });
  });
  await ctx.queues.engage.add(
    'report',
    { task: 'report', tenantId: a.tenantId, reportRunId: run.id },
    { jobId: `report-${run.id}` },
  );
  return runOut(run);
}

export async function getRun(ctx: AppContext, a: EActor, id: string) {
  must(a, 'analytics:view');
  const r = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.reportRun.findFirst({ where: { id, workspaceId: a.workspaceId } }),
  );
  if (!r) throw new AppError('not_found');
  return runOut(r);
}

export async function downloadRun(ctx: AppContext, a: EActor, id: string) {
  must(a, 'analytics:view');
  const r = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.reportRun.findFirst({ where: { id, workspaceId: a.workspaceId } }),
  );
  if (!r) throw new AppError('not_found');
  if (r.status !== 'done' || !r.storageKey) throw new AppError('conflict', `report is ${r.status}`);
  const type =
    r.format === 'pdf'
      ? 'application/pdf'
      : r.format === 'xlsx'
        ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        : 'text/csv; charset=utf-8';
  return {
    url: await ctx.storage.presignGet(r.storageKey, {
      expiresS: 300,
      filename: `report-${isoDay(r.createdAt)}.${r.format === 'csv' ? 'zip' : r.format}`,
      contentType: r.format === 'csv' ? 'application/zip' : type,
    }),
  };
}

/** One table as CSV, straight away (Post Performance and By Campaign "Download CSV"). */
export async function tableAsCsv(ctx: AppContext, a: EActor, which: 'posts' | 'campaigns', q: Period) {
  if (which === 'posts') {
    const r = await postPerformance(ctx, a, q);
    const t: ReportTable = {
      title: 'posts',
      columns: [
        { key: 'published', label: 'Published' },
        { key: 'platform', label: 'Platform' },
        { key: 'channel', label: 'Channel' },
        { key: 'title', label: 'Post' },
        { key: 'views', label: 'Views', kind: 'number' },
        { key: 'engagements', label: 'Engagements', kind: 'number' },
        { key: 'clicks', label: 'Clicks', kind: 'number' },
        { key: 'rate', label: 'Engagement rate', kind: 'percent' },
        { key: 'url', label: 'Link' },
      ],
      rows: r.posts.map((p) => ({
        published: p.publishedAt.toISOString(),
        platform: p.platform,
        channel: p.channelName,
        title: p.title,
        views: p.views,
        engagements: p.engagements,
        clicks: p.clicks,
        rate: p.rate,
        url: p.url,
      })),
    };
    return tableCsv(t);
  }
  const r = await campaignsReport(ctx, a, q);
  return tableCsv({
    title: 'campaigns',
    columns: [
      { key: 'name', label: 'Campaign' },
      { key: 'status', label: 'Status' },
      { key: 'posts', label: 'Posts', kind: 'number' },
      { key: 'views', label: 'Views', kind: 'number' },
      { key: 'engagements', label: 'Engagements', kind: 'number' },
      { key: 'spent', label: 'Spend (minor units)', kind: 'number' },
      { key: 'currency', label: 'Currency' },
    ],
    rows: r.campaigns.map((c) => ({
      name: c.name,
      status: c.status,
      posts: c.posts,
      views: c.views,
      engagements: c.engagements,
      spent: c.spentMinor,
      currency: c.currency,
    })),
  });
}

export { buildReportModel };
