/**
 * Audit rules over a crawl. Each rule is narrow on purpose: a finding must be something a person can fix, and the test
 * fixture site holds the crawler to "every seeded issue, nothing else".
 */
import type { CrawlResult, Page } from './crawl.js';

export type Severity = 'error' | 'warning' | 'notice';

export interface SeoIssue {
  code: string;
  severity: Severity;
  url: string;
  /** link target, image source, duplicate group … */
  detail?: string | undefined;
}

export const LIMITS = { titleMax: 60, descriptionMax: 160, largePageBytes: 1_000_000 } as const;

export const SEVERITY: Record<string, Severity> = {
  title_missing: 'error',
  title_too_long: 'warning',
  title_duplicate: 'warning',
  meta_description_missing: 'warning',
  meta_description_too_long: 'notice',
  meta_description_duplicate: 'notice',
  h1_missing: 'warning',
  h1_multiple: 'notice',
  img_alt_missing: 'warning',
  lang_missing: 'notice',
  viewport_missing: 'warning',
  og_missing: 'notice',
  noindex: 'notice',
  canonical_to_error: 'warning',
  mixed_content: 'error',
  large_page: 'notice',
  local_business_schema_missing: 'notice',
  invalid_structured_data: 'warning',
  broken_internal_link: 'error',
  broken_external_link: 'warning',
  page_error: 'error',
  redirect_chain: 'warning',
  blocked_by_robots: 'notice',
  sitemap_missing: 'warning',
};

const LOCAL_TYPES = new Set([
  'LocalBusiness',
  'Organization',
  'Restaurant',
  'Store',
  'Bakery',
  'FoodEstablishment',
  'ProfessionalService',
]);

export function audit(c: CrawlResult): SeoIssue[] {
  const out: SeoIssue[] = [];
  const add = (code: string, url: string, detail?: string) =>
    out.push({ code, severity: SEVERITY[code]!, url, ...(detail !== undefined ? { detail } : {}) });
  const html = c.pages.filter((p) => p.status >= 200 && p.status < 300 && p.contentType.includes('html'));
  const status = (u: string) => c.statuses[u] ?? c.pages.find((p) => p.url === u)?.status;

  if (!c.sitemap.found) add('sitemap_missing', c.origin + '/');

  const byTitle = new Map<string, Page[]>();
  const byDesc = new Map<string, Page[]>();
  for (const p of html) {
    const indexable = !/noindex/i.test(p.robots ?? '');
    if (p.title === null || p.title === '') add('title_missing', p.url);
    else {
      if ([...p.title].length > LIMITS.titleMax) add('title_too_long', p.url, String([...p.title].length));
      if (indexable) byTitle.set(p.title.toLowerCase(), [...(byTitle.get(p.title.toLowerCase()) ?? []), p]);
    }
    if (p.metaDescription === null || p.metaDescription === '') add('meta_description_missing', p.url);
    else {
      if ([...p.metaDescription].length > LIMITS.descriptionMax)
        add('meta_description_too_long', p.url, String([...p.metaDescription].length));
      if (indexable)
        byDesc.set(p.metaDescription.toLowerCase(), [
          ...(byDesc.get(p.metaDescription.toLowerCase()) ?? []),
          p,
        ]);
    }
    if (p.h1.length === 0) add('h1_missing', p.url);
    else if (p.h1.length > 1) add('h1_multiple', p.url, String(p.h1.length));
    for (const img of p.images) if (img.alt === null) add('img_alt_missing', p.url, img.src);
    if (!p.lang) add('lang_missing', p.url);
    if (!p.viewport) add('viewport_missing', p.url);
    if (!p.og['og:title'] || !p.og['og:image']) add('og_missing', p.url);
    if (!indexable) add('noindex', p.url);
    if (p.canonical && p.canonical !== p.url) {
      const s = status(p.canonical);
      if (s !== undefined && (s === 0 || s >= 400)) add('canonical_to_error', p.url, p.canonical);
    }
    for (const r of p.insecureResources) add('mixed_content', p.url, r);
    if (p.bytes > LIMITS.largePageBytes) add('large_page', p.url, String(p.bytes));
    if (p.jsonLdTypes.includes('invalid')) add('invalid_structured_data', p.url);
    if (p.url === c.start && !p.jsonLdTypes.some((t) => LOCAL_TYPES.has(t)))
      add('local_business_schema_missing', p.url);
  }
  for (const group of byTitle.values())
    if (group.length > 1)
      for (const p of group)
        add(
          'title_duplicate',
          p.url,
          group
            .map((g) => g.url)
            .filter((u) => u !== p.url)
            .join(' '),
        );
  for (const group of byDesc.values())
    if (group.length > 1)
      for (const p of group)
        add(
          'meta_description_duplicate',
          p.url,
          group
            .map((g) => g.url)
            .filter((u) => u !== p.url)
            .join(' '),
        );

  // links
  for (const p of html) {
    const done = new Set<string>();
    for (const l of p.links) {
      if (done.has(l.href)) continue;
      done.add(l.href);
      const s = status(l.href);
      if (s === undefined) continue;
      if (s === 0 || s >= 400)
        add(l.internal ? 'broken_internal_link' : 'broken_external_link', p.url, l.href);
    }
  }
  for (const p of c.pages) {
    if (p.status >= 400) add('page_error', p.url, String(p.status));
  }
  const chainSeen = new Set<string>();
  for (const ch of c.redirectChains) {
    if (ch.length < 3 || chainSeen.has(ch[0]!)) continue;
    chainSeen.add(ch[0]!);
    add('redirect_chain', ch[0]!, ch.join(' → '));
  }
  for (const u of c.blockedByRobots) add('blocked_by_robots', u);
  return out;
}

/** 0–100: share of pages free of each weight of problem. */
export function healthScore(issues: SeoIssue[], pages: number): number {
  if (pages <= 0) return 0;
  const w = { error: 3, warning: 1, notice: 0.25 } as const;
  const penalty = issues.reduce((s, i) => s + w[i.severity], 0);
  return Math.max(0, Math.round(100 * (1 - Math.min(1, penalty / (pages * 4)))));
}

export function summarise(issues: SeoIssue[]) {
  const by = (sev: Severity) => issues.filter((i) => i.severity === sev).length;
  const codes: Record<string, number> = {};
  for (const i of issues) codes[i.code] = (codes[i.code] ?? 0) + 1;
  return { errors: by('error'), warnings: by('warning'), notices: by('notice'), codes };
}
