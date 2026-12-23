/**
 * SEO jobs over Postgres, shared by the API and the worker: site crawls (audit, health score, issues, follow-up
 * tasks) and rank checks for tracked keywords. Sample sites (the fictional Mboa Foods site) are crawled from the
 * built-in fixture website; every other site goes through publicFetch, which refuses private network addresses.
 */
import { withTenant, type Db } from '@md/db';
import {
  audit,
  crawl,
  fixtureSiteFetch,
  FIXTURE_ORIGIN,
  healthScore,
  pageSpeed,
  summarise,
  type FetchFn as SeoFetch,
} from '@md/seo';
import type { Log } from './billing.js';
import type { GrowthConfig, Providers } from './config.js';
import { publicFetch } from './net.js';

export interface SeoDeps {
  db: Db;
  sysDb: Db;
  providers: Providers;
  config: Pick<GrowthConfig, 'GOOGLE_PAGESPEED_KEY' | 'SEO_MODE'>;
  log: Log;
  now: () => Date;
  /** overrides the outbound fetch for non-sample sites (tests) */
  fetch?: SeoFetch;
  maxPages?: number;
}

/** Issue codes that become a task on the Recommendations board (one open task per code and page). */
const TASK_TITLES: Record<string, string> = {
  title_missing: 'Add a page title',
  title_too_long: 'Shorten the page title',
  title_duplicate: 'Give this page its own title',
  meta_description_missing: 'Write a meta description',
  h1_missing: 'Add one main heading (H1)',
  img_alt_missing: 'Describe images with alt text',
  viewport_missing: 'Add a mobile viewport tag',
  canonical_to_error: 'Point the canonical link to a working page',
  mixed_content: 'Load every resource over https',
  large_page: 'Make this page lighter for mobile data',
  local_business_schema_missing: 'Add business details (structured data)',
  invalid_structured_data: 'Fix the structured data',
  broken_internal_link: 'Fix a broken link',
  broken_external_link: 'Update or remove a dead outside link',
  page_error: 'Fix or redirect a page that returns an error',
  redirect_chain: 'Point links straight to the final address',
  sitemap_missing: 'Publish a sitemap',
};
const ERRORS_FIRST = { error: 'high', warning: 'medium', notice: 'low' } as const;

export async function runCrawl(d: SeoDeps, tenantId: string, crawlId: string): Promise<string> {
  const job = await withTenant(d.db, tenantId, async (tx) => {
    const c = await tx.seoCrawl.findUnique({ where: { id: crawlId }, include: { site: true } });
    if (!c || c.status !== 'queued') return null;
    await tx.seoCrawl.update({ where: { id: c.id }, data: { status: 'running', startedAt: d.now() } });
    return c;
  });
  if (!job) return 'skipped';
  const sample = job.site.sample || new URL(job.site.url).origin === FIXTURE_ORIGIN;
  try {
    const result = await crawl(job.site.url, {
      fetch: sample ? fixtureSiteFetch() : (d.fetch ?? (publicFetch() as SeoFetch)),
      maxPages: d.maxPages ?? 200,
      maxDepth: 5,
      checkExternal: !sample,
      delayMs: sample ? 0 : 250,
    });
    const issues = audit(result);
    const score = healthScore(issues, result.pages.length);
    let speed = null;
    if (!sample && d.config.SEO_MODE === 'live' && d.config.GOOGLE_PAGESPEED_KEY) {
      speed = await pageSpeed(job.site.url, d.config.GOOGLE_PAGESPEED_KEY).catch((err: unknown) => {
        d.log.warn({ err: (err as Error).message }, 'pagespeed failed');
        return null;
      });
    }
    await withTenant(d.db, tenantId, async (tx) => {
      await tx.seoIssue.createMany({
        data: issues.map((i) => ({
          tenantId,
          crawlId,
          code: i.code,
          severity: i.severity,
          url: i.url,
          detail: i.detail ?? null,
        })),
      });
      await tx.seoCrawl.update({
        where: { id: crawlId },
        data: {
          status: 'done',
          pages: result.pages.length,
          score,
          summary: {
            ...summarise(issues),
            truncated: result.truncated,
            sitemap: result.sitemap,
            robotsFound: result.robotsFound,
            blockedByRobots: result.blockedByRobots.length,
          },
          pageSpeed: speed ? { ...speed } : undefined,
          finishedAt: d.now(),
        },
      });
      // Follow-up tasks for fixable issues; the partial unique index keeps one open task per code and page.
      for (const i of issues) {
        const title = TASK_TITLES[i.code];
        if (!title) continue;
        await tx.$executeRaw`
          INSERT INTO seo_tasks (tenant_id, site_id, title, issue_code, url, priority, created_by)
          VALUES (${tenantId}::uuid, ${job.siteId}::uuid, ${title}, ${i.code}, ${i.url}, ${ERRORS_FIRST[i.severity]}, ${job.createdBy}::uuid)
          ON CONFLICT DO NOTHING`;
      }
      // Tasks whose issue is gone are closed automatically.
      await tx.$executeRaw`
        UPDATE seo_tasks t SET status = 'done', updated_at = now()
         WHERE t.site_id = ${job.siteId}::uuid AND t.issue_code IS NOT NULL AND t.status IN ('open', 'in_progress')
           AND NOT EXISTS (SELECT 1 FROM seo_issues i WHERE i.crawl_id = ${crawlId}::uuid AND i.code = t.issue_code AND i.url = t.url)`;
    });
    return 'done';
  } catch (err) {
    await withTenant(d.db, tenantId, (tx) =>
      tx.seoCrawl.update({
        where: { id: crawlId },
        data: { status: 'failed', error: (err as Error).message.slice(0, 300), finishedAt: d.now() },
      }),
    );
    d.log.warn({ crawlId, err: (err as Error).message }, 'crawl failed');
    return 'failed';
  }
}

/** Checks the position of every tracked keyword of a site once per day. */
export async function checkRanks(d: SeoDeps, tenantId: string, siteId: string): Promise<number> {
  const now = d.now();
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const { site, keywords } = await withTenant(d.db, tenantId, async (tx) => ({
    site: await tx.seoSite.findUnique({ where: { id: siteId } }),
    keywords: await tx.seoKeyword.findMany({
      where: { siteId, tracked: true, rankings: { none: { checkedAt: { gte: day } } } },
      take: 100,
    }),
  }));
  if (!site || site.deletedAt) return 0;
  let n = 0;
  for (const k of keywords) {
    try {
      const pos = await d.providers.keywords.position(k.keyword, site.url, k.language);
      await withTenant(d.db, tenantId, (tx) =>
        tx.seoRanking.create({
          data: {
            tenantId,
            keywordId: k.id,
            checkedAt: now,
            position: pos.position,
            url: pos.url,
            source: d.providers.keywords.id,
          },
        }),
      );
      n += 1;
    } catch (err) {
      d.log.warn({ keywordId: k.id, err: (err as Error).message }, 'rank check failed');
    }
  }
  return n;
}

/** Registered md_system use: sites with tracked keywords not checked today, across organisations. */
export async function sitesDueForRanks(
  sysDb: Db,
  now: Date,
): Promise<{ tenantId: string; siteId: string }[]> {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const rows = await sysDb.$queryRaw<{ tenant_id: string; site_id: string }[]>`
    SELECT DISTINCT k.tenant_id, k.site_id FROM seo_keywords k JOIN seo_sites s ON s.id = k.site_id AND s.deleted_at IS NULL
     WHERE k.tracked AND NOT EXISTS (SELECT 1 FROM seo_rankings r WHERE r.keyword_id = k.id AND r.checked_at >= ${day})
     LIMIT 500`;
  return rows.map((r) => ({ tenantId: r.tenant_id, siteId: r.site_id }));
}
