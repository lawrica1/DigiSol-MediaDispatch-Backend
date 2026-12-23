/**
 * SEO & Discoverability (3.5): sites, crawls and audits, keyword research, social search scoring, rank tracking,
 * local SEO (name, address and phone consistency), AI search visibility, a recommendations board and reports.
 *
 * Workspace level: seo:view to look, seo:manage to add sites, crawl, research keywords and change tasks. Keyword
 * volumes and positions come from DataForSEO in live mode and from a sample source in sandbox mode (marked sample on
 * screen). A crawl runs in the worker and goes only to public addresses.
 */
import { AppError } from '@md/core';
import { withTenant } from '@md/db';
import { assertPublicUrl, BlockedUrlError } from '@md/growth';
import { FIXTURE_ORIGIN, napConsistency, rankChange, scoreCaption, SEVERITY, type Listing } from '@md/seo';
import type { Language } from '@md/ai-gateway';
import type { AppContext } from '../context.js';
import { audit } from './audit.js';
import { visibility } from './ai.js';
import { spend } from './billing.js';
import { dateOnly, must, type EActor } from './engage-common.js';

const DAY = 86_400_000;

async function site(ctx: AppContext, a: EActor, id: string) {
  const s = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.seoSite.findFirst({ where: { id, workspaceId: a.workspaceId, deletedAt: null } }),
  );
  if (!s) throw new AppError('not_found', 'site not found');
  return s;
}

export async function sites(ctx: AppContext, a: EActor) {
  must(a, 'seo:view');
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const rows = await tx.seoSite.findMany({
      where: { workspaceId: a.workspaceId, deletedAt: null },
      orderBy: { createdAt: 'asc' },
    });
    const last = await Promise.all(
      rows.map((s) =>
        tx.seoCrawl.findFirst({
          where: { siteId: s.id },
          orderBy: { createdAt: 'desc' },
          select: { id: true, status: true, score: true, finishedAt: true },
        }),
      ),
    );
    return rows.map((s, i) => ({
      id: s.id,
      url: s.url,
      brand: s.brand,
      competitors: s.competitors,
      language: s.language,
      sample: s.sample,
      lastCrawl: last[i],
    }));
  });
}

export async function addSite(
  ctx: AppContext,
  a: EActor,
  b: { url: string; brand: string; competitors: string[]; language: 'fr' | 'en' },
) {
  must(a, 'seo:manage');
  let u: URL;
  try {
    u = new URL(b.url);
    if (u.origin !== FIXTURE_ORIGIN) u = await assertPublicUrl(b.url);
  } catch (e) {
    throw new AppError('validation_failed', 'url', {
      url: e instanceof BlockedUrlError ? e.reason : 'invalid',
    });
  }
  const url = `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '') || ''}`;
  const row = await withTenant(ctx.db, a.tenantId, async (tx) => {
    if (await tx.seoSite.findFirst({ where: { workspaceId: a.workspaceId, url, deletedAt: null } }))
      throw new AppError('conflict', 'site exists', { url: 'duplicate' });
    return tx.seoSite.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: a.workspaceId,
        url,
        brand: b.brand,
        competitors: b.competitors,
        language: b.language,
        sample: u.origin === FIXTURE_ORIGIN,
        createdBy: a.userId,
      },
    });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'seo.site_added',
    entityType: 'seo_site',
    entityId: row.id,
    ...a.meta,
  });
  return { id: row.id };
}

export async function overview(ctx: AppContext, a: EActor, siteId: string) {
  must(a, 'seo:view');
  const s = await site(ctx, a, siteId);
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const crawls = await tx.seoCrawl.findMany({
      where: { siteId, status: 'done' },
      orderBy: { createdAt: 'desc' },
      take: 6,
      select: { id: true, score: true, pages: true, summary: true, finishedAt: true },
    });
    const running = await tx.seoCrawl.findFirst({
      where: { siteId, status: { in: ['queued', 'running'] } },
      select: { id: true, status: true },
    });
    const tracked = await tx.seoKeyword.findMany({
      where: { siteId, tracked: true },
      include: { rankings: { orderBy: { checkedAt: 'desc' }, take: 8 } },
    });
    const ranks = tracked.map((k) => {
      const now = k.rankings[0]?.position ?? null;
      const before =
        k.rankings.find((r) => r.checkedAt.getTime() <= (k.rankings[0]?.checkedAt.getTime() ?? 0) - 6 * DAY)
          ?.position ??
        k.rankings.at(-1)?.position ??
        null;
      return { keyword: k.keyword, position: now, change: rankChange(before, now) };
    });
    const positions = ranks.map((r) => r.position).filter((p): p is number => p !== null);
    const tasks = await tx.seoTask.groupBy({ by: ['status'], where: { siteId }, _count: true });
    const vis = await tx.aiVisibilityCheck.findFirst({ where: { siteId }, orderBy: { checkedAt: 'desc' } });
    return {
      site: { id: s.id, url: s.url, brand: s.brand, sample: s.sample },
      score: crawls[0]?.score ?? null,
      scoreTrend: crawls.map((c) => ({ at: c.finishedAt, score: c.score })).reverse(),
      lastCrawl: crawls[0] ?? null,
      running,
      keywords: {
        tracked: tracked.length,
        averagePosition: positions.length
          ? Math.round((positions.reduce((x, y) => x + y, 0) / positions.length) * 10) / 10
          : null,
        top10: positions.filter((p) => p <= 10).length,
      },
      movers: ranks
        .filter((r) => r.change !== null && r.change !== 0)
        .sort((x, y) => Math.abs(y.change!) - Math.abs(x.change!))
        .slice(0, 5),
      tasks: Object.fromEntries(tasks.map((t) => [t.status, t._count])),
      aiVisibility: vis
        ? { question: vis.question, brandPosition: vis.brandPosition, checkedAt: vis.checkedAt }
        : null,
      dataSource: ctx.growth.keywords.id,
    };
  });
}

// ───────────── Crawls ─────────────

export async function startCrawl(ctx: AppContext, a: EActor, siteId: string) {
  must(a, 'seo:manage');
  await ctx.limiter.hit('seo:job', a.userId);
  await site(ctx, a, siteId);
  const c = await withTenant(ctx.db, a.tenantId, async (tx) => {
    if (await tx.seoCrawl.findFirst({ where: { siteId, status: { in: ['queued', 'running'] } } }))
      throw new AppError('conflict', 'crawl already running', { crawl: 'running' });
    return tx.seoCrawl.create({ data: { tenantId: a.tenantId, siteId, createdBy: a.userId } });
  });
  await ctx.queues.growth.add(
    'growth',
    { task: 'seo-crawl', tenantId: a.tenantId, crawlId: c.id },
    { jobId: `crawl-${c.id}` },
  );
  return { id: c.id, status: c.status };
}

export async function crawls(ctx: AppContext, a: EActor, siteId: string) {
  must(a, 'seo:view');
  await site(ctx, a, siteId);
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.seoCrawl.findMany({ where: { siteId }, orderBy: { createdAt: 'desc' }, take: 20 }),
  );
  return rows.map((c) => ({
    id: c.id,
    status: c.status,
    pages: c.pages,
    score: c.score,
    summary: c.summary,
    error: c.error,
    startedAt: c.startedAt,
    finishedAt: c.finishedAt,
    createdAt: c.createdAt,
  }));
}

export async function crawl(ctx: AppContext, a: EActor, id: string) {
  must(a, 'seo:view');
  const c = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.seoCrawl.findFirst({
      where: { id, site: { workspaceId: a.workspaceId } },
      include: { issues: { orderBy: [{ severity: 'asc' }, { code: 'asc' }, { url: 'asc' }] } },
    }),
  );
  if (!c) throw new AppError('not_found', 'crawl not found');
  const groups: Record<
    string,
    { code: string; severity: string; count: number; items: { url: string; detail: string | null }[] }
  > = {};
  for (const i of c.issues) {
    const g = (groups[i.code] ??= { code: i.code, severity: i.severity, count: 0, items: [] });
    g.count += 1;
    if (g.items.length < 50) g.items.push({ url: i.url, detail: i.detail });
  }
  const order = { error: 0, warning: 1, notice: 2 } as Record<string, number>;
  return {
    id: c.id,
    status: c.status,
    pages: c.pages,
    score: c.score,
    summary: c.summary,
    pageSpeed: c.pageSpeed,
    error: c.error,
    finishedAt: c.finishedAt,
    groups: Object.values(groups).sort(
      (x, y) => order[x.severity]! - order[y.severity]! || y.count - x.count,
    ),
  };
}

export const ISSUE_CODES = Object.keys(SEVERITY);

// ───────────── Keywords and ranks ─────────────

export async function research(
  ctx: AppContext,
  a: EActor,
  b: { siteId: string; keywords: string[]; language: 'fr' | 'en' },
) {
  must(a, 'seo:manage');
  await ctx.limiter.hit('seo:job', a.userId);
  await site(ctx, a, b.siteId);
  const list = [...new Set(b.keywords.map((k) => k.trim().toLowerCase()).filter(Boolean))].slice(0, 50);
  if (!list.length) throw new AppError('validation_failed', 'keywords', { keywords: 'required' });
  if (ctx.growth.keywords.id === 'unconfigured')
    throw new AppError('provider_unavailable', 'keyword data is not set up for this platform');
  // Live data costs money per lookup: 1 SEO credit per 10 keywords. Sample data is free.
  const sample = ctx.growth.keywords.id === 'sandbox';
  if (!sample) await spend(ctx, a, 'seo', Math.ceil(list.length / 10), 'seo_keyword_research');
  let vols;
  try {
    vols = await ctx.growth.keywords.volumes(list, b.language);
  } catch {
    throw new AppError('provider_unavailable', 'keyword data unavailable');
  }
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    for (const v of vols) {
      const data = {
        volume: v.volume,
        competition: v.competition?.toLowerCase() ?? null,
        cpcUsd: v.cpcUsd,
        trend: v.trend,
        source: ctx.growth.keywords.id,
      };
      await tx.seoKeyword.upsert({
        where: { siteId_keyword_language: { siteId: b.siteId, keyword: v.keyword, language: b.language } },
        update: data,
        create: { tenantId: a.tenantId, siteId: b.siteId, keyword: v.keyword, language: b.language, ...data },
      });
    }
  });
  return { sample, results: vols };
}

export async function keywords(ctx: AppContext, a: EActor, siteId: string) {
  must(a, 'seo:view');
  await site(ctx, a, siteId);
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.seoKeyword.findMany({ where: { siteId }, orderBy: [{ tracked: 'desc' }, { volume: 'desc' }] }),
  );
  return rows.map((k) => ({
    id: k.id,
    keyword: k.keyword,
    language: k.language,
    volume: k.volume,
    competition: k.competition,
    cpcUsd: k.cpcUsd === null ? null : Number(k.cpcUsd),
    trend: k.trend,
    tracked: k.tracked,
    source: k.source,
  }));
}

export async function trackKeyword(ctx: AppContext, a: EActor, id: string, tracked: boolean) {
  must(a, 'seo:manage');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const k = await tx.seoKeyword.findFirst({ where: { id, site: { workspaceId: a.workspaceId } } });
    if (!k) throw new AppError('not_found', 'keyword not found');
    if (
      tracked &&
      !k.tracked &&
      (await tx.seoKeyword.count({ where: { siteId: k.siteId, tracked: true } })) >= 100
    )
      throw new AppError('conflict', 'tracking limit', { tracked: 'limit_100' });
    await tx.seoKeyword.update({ where: { id }, data: { tracked } });
  });
}

export async function rankings(ctx: AppContext, a: EActor, siteId: string, days = 30) {
  must(a, 'seo:view');
  await site(ctx, a, siteId);
  const since = new Date(ctx.now().getTime() - days * DAY);
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.seoKeyword.findMany({
      where: { siteId, tracked: true },
      include: { rankings: { where: { checkedAt: { gte: since } }, orderBy: { checkedAt: 'asc' } } },
      orderBy: { keyword: 'asc' },
    }),
  );
  return {
    days,
    sample: rows.some((k) => k.source === 'sandbox'),
    keywords: rows.map((k) => {
      const series = k.rankings.map((r) => ({
        day: r.checkedAt.toISOString().slice(0, 10),
        position: r.position,
      }));
      const last = series.at(-1)?.position ?? null;
      const first = series[0]?.position ?? null;
      return {
        id: k.id,
        keyword: k.keyword,
        language: k.language,
        volume: k.volume,
        position: last,
        best: series.reduce<number | null>(
          (b, s) => (s.position !== null && (b === null || s.position < b) ? s.position : b),
          null,
        ),
        change: rankChange(first, last),
        url: k.rankings.at(-1)?.url ?? null,
        series,
      };
    }),
  };
}

export async function checkRanksNow(ctx: AppContext, a: EActor, siteId: string) {
  must(a, 'seo:manage');
  await ctx.limiter.hit('seo:job', a.userId);
  await site(ctx, a, siteId);
  await ctx.queues.growth.add(
    'growth',
    { task: 'seo-ranks', tenantId: a.tenantId, siteId },
    { jobId: `ranks-${siteId}-${ctx.now().toISOString().slice(0, 10)}` },
  );
  return { queued: true };
}

// ───────────── Social search, local SEO, AI visibility ─────────────

export function socialScore(
  a: EActor,
  b: {
    caption: string;
    platform: string;
    keyword: string;
    altText?: string | undefined;
    location?: string | undefined;
  },
) {
  must(a, 'seo:view');
  return scoreCaption(b);
}

export async function local(ctx: AppContext, a: EActor, b: { listings?: Listing[] | undefined }) {
  must(a, 'seo:view');
  const locs = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.location.findMany({
      where: { workspaceId: a.workspaceId, deletedAt: null },
      orderBy: { name: 'asc' },
    }),
  );
  return locs.map((l) => {
    const own: Listing = {
      source: 'MediaDispatch',
      name: l.name,
      address: l.address,
      phone: l.phoneE164 ?? '',
      hours: Object.keys(l.hours as object).length ? JSON.stringify(l.hours) : undefined,
    };
    const others = (b.listings ?? []).filter((x) => x.source && x.name);
    const checks = [
      { id: 'address', ok: !!l.address },
      { id: 'map_position', ok: l.lat !== null && l.lng !== null },
      { id: 'phone', ok: !!l.phoneE164 },
      { id: 'hours', ok: Object.keys(l.hours as object).length > 0 },
      { id: 'public', ok: l.public },
      { id: 'google_place', ok: !!l.placeId },
    ];
    return {
      id: l.id,
      name: l.name,
      city: l.city,
      checks,
      score: Math.round((checks.filter((c) => c.ok).length / checks.length) * 100),
      nap: napConsistency([own, ...others]),
    };
  });
}

export async function aiVisibility(
  ctx: AppContext,
  a: EActor,
  b: { siteId: string; question: string; language: Language },
) {
  must(a, 'seo:view');
  const s = await site(ctx, a, b.siteId);
  const r = await visibility(ctx, a, {
    question: b.question,
    brand: s.brand,
    competitors: s.competitors.map((c) => c.replace(/\.demo\.example$|\.[a-z.]+$/, '').replace(/-/g, ' ')),
    language: b.language,
  });
  const row = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.aiVisibilityCheck.create({
      data: {
        tenantId: a.tenantId,
        siteId: s.id,
        question: b.question,
        language: b.language,
        answer: r.answer,
        brandPosition: r.report.brand.position,
        competitors: r.report.competitors as object,
        provider: r.provider,
        createdBy: a.userId,
      },
    }),
  );
  return { id: row.id, answer: r.answer, report: r.report, credits: r.credits, sandbox: r.sandbox };
}

export async function aiVisibilityChecks(ctx: AppContext, a: EActor, siteId: string) {
  must(a, 'seo:view');
  await site(ctx, a, siteId);
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.aiVisibilityCheck.findMany({ where: { siteId }, orderBy: { checkedAt: 'desc' }, take: 50 }),
  );
  return rows.map((r) => ({
    id: r.id,
    question: r.question,
    language: r.language,
    answer: r.answer,
    brandPosition: r.brandPosition,
    competitors: r.competitors,
    provider: r.provider,
    checkedAt: r.checkedAt,
  }));
}

// ───────────── Recommendations and tasks ─────────────

export async function tasks(ctx: AppContext, a: EActor, siteId: string) {
  must(a, 'seo:view');
  await site(ctx, a, siteId);
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.seoTask.findMany({
      where: { siteId },
      orderBy: [{ status: 'asc' }, { priority: 'asc' }, { createdAt: 'asc' }],
      take: 500,
    }),
  );
  return rows.map((t) => ({
    id: t.id,
    title: t.title,
    issueCode: t.issueCode,
    url: t.url,
    status: t.status,
    priority: t.priority,
    assigneeId: t.assigneeId,
    dueDate: t.dueDate?.toISOString().slice(0, 10) ?? null,
    createdAt: t.createdAt,
  }));
}

export async function addTask(
  ctx: AppContext,
  a: EActor,
  b: {
    siteId: string;
    title: string;
    url?: string | undefined;
    priority: 'high' | 'medium' | 'low';
    dueDate?: string | undefined;
  },
) {
  must(a, 'seo:manage');
  await site(ctx, a, b.siteId);
  const t = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.seoTask.create({
      data: {
        tenantId: a.tenantId,
        siteId: b.siteId,
        title: b.title,
        url: b.url ?? null,
        priority: b.priority,
        dueDate: b.dueDate ? dateOnly(b.dueDate) : null,
        createdBy: a.userId,
      },
    }),
  );
  return { id: t.id };
}

export async function updateTask(
  ctx: AppContext,
  a: EActor,
  id: string,
  b: {
    status?: 'open' | 'in_progress' | 'done' | 'dismissed' | undefined;
    priority?: 'high' | 'medium' | 'low' | undefined;
    assigneeId?: string | null | undefined;
    dueDate?: string | null | undefined;
  },
) {
  must(a, 'seo:manage');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const t = await tx.seoTask.findFirst({ where: { id, site: { workspaceId: a.workspaceId } } });
    if (!t) throw new AppError('not_found', 'task not found');
    if (
      b.assigneeId &&
      !(await tx.membership.findFirst({
        where: {
          userId: b.assigneeId,
          tenantId: a.tenantId,
          OR: [{ workspaceId: null }, { workspaceId: a.workspaceId }],
        },
      }))
    )
      throw new AppError('validation_failed', 'assignee', { assigneeId: 'not_member' });
    await tx.seoTask.update({
      where: { id },
      data: {
        ...(b.status ? { status: b.status } : {}),
        ...(b.priority ? { priority: b.priority } : {}),
        ...(b.assigneeId !== undefined ? { assigneeId: b.assigneeId } : {}),
        ...(b.dueDate !== undefined ? { dueDate: b.dueDate ? dateOnly(b.dueDate) : null } : {}),
      },
    });
  });
}

// ───────────── Reports ─────────────

/** One-page monthly summary: health score, issues fixed, keyword movement, tasks done, AI visibility. */
export async function report(ctx: AppContext, a: EActor, siteId: string, month?: string) {
  must(a, 'seo:view');
  const s = await site(ctx, a, siteId);
  const now = ctx.now();
  const [y, m] = (month ?? now.toISOString().slice(0, 7)).split('-').map(Number) as [number, number];
  const from = new Date(Date.UTC(y, m - 1, 1));
  const to = new Date(Date.UTC(y, m, 1));
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const crawlsIn = await tx.seoCrawl.findMany({
      where: { siteId, status: 'done', finishedAt: { gte: from, lt: to } },
      orderBy: { finishedAt: 'asc' },
      select: { score: true, finishedAt: true, summary: true, pages: true },
    });
    const done = await tx.seoTask.count({
      where: { siteId, status: 'done', updatedAt: { gte: from, lt: to } },
    });
    const open = await tx.seoTask.count({ where: { siteId, status: { in: ['open', 'in_progress'] } } });
    const kws = await tx.seoKeyword.findMany({
      where: { siteId, tracked: true },
      include: { rankings: { where: { checkedAt: { gte: from, lt: to } }, orderBy: { checkedAt: 'asc' } } },
    });
    const vis = await tx.aiVisibilityCheck.findMany({
      where: { siteId, checkedAt: { gte: from, lt: to } },
      select: { brandPosition: true },
    });
    return {
      site: { url: s.url, brand: s.brand, sample: s.sample },
      month: `${y}-${String(m).padStart(2, '0')}`,
      score: {
        start: crawlsIn[0]?.score ?? null,
        end: crawlsIn.at(-1)?.score ?? null,
        crawls: crawlsIn.length,
      },
      tasks: { done, open },
      keywords: kws.map((k) => {
        const first = k.rankings[0]?.position ?? null;
        const last = k.rankings.at(-1)?.position ?? null;
        return { keyword: k.keyword, start: first, end: last, change: rankChange(first, last) };
      }),
      aiVisibility: { checks: vis.length, named: vis.filter((v) => v.brandPosition !== null).length },
      generatedAt: now,
      dataSource: ctx.growth.keywords.id,
    };
  });
}
