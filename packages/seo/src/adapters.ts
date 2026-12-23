/**
 * Search data adapters.
 * - DataForSEO (Basic auth login:password): Google Ads search volume and SERP positions, Cameroon = location 2120.
 * - Google PageSpeed Insights v5 (API key): mobile performance score and Core Web Vitals.
 * - Google Search Console Search Analytics (OAuth access token with webmasters.readonly): clicks, impressions, position.
 * Sandbox versions return fixed sample numbers, clearly marked, for development and E2E.
 */
import type { FetchFn } from './crawl.js';

export class SeoDataError extends Error {
  constructor(
    readonly source: string,
    readonly code: string,
  ) {
    super(`${source}: ${code}`);
    this.name = 'SeoDataError';
  }
}

async function json<T>(source: string, f: FetchFn, url: string, init: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await f(url, { ...init, signal: AbortSignal.timeout(60_000) });
  } catch {
    throw new SeoDataError(source, 'unreachable');
  }
  if (res.status === 401 || res.status === 403) throw new SeoDataError(source, 'credentials_refused');
  if (res.status === 429) throw new SeoDataError(source, 'rate_limited');
  if (!res.ok) throw new SeoDataError(source, `http_${res.status}`);
  return (await res.json()) as T;
}

export const CAMEROON_LOCATION = 2120;

export interface KeywordVolume {
  keyword: string;
  volume: number | null;
  competition: string | null;
  cpcUsd: number | null;
  trend: number[];
}

export interface SerpPosition {
  keyword: string;
  /** null = not in the top `depth` results */
  position: number | null;
  url: string | null;
  checkedAt: string;
}

export interface KeywordSource {
  readonly id: string;
  volumes(keywords: string[], language: string): Promise<KeywordVolume[]>;
  position(keyword: string, domain: string, language: string): Promise<SerpPosition>;
}

interface D4sTask<R> {
  status_code: number;
  status_message: string;
  result: R[] | null;
}

export class DataForSeo implements KeywordSource {
  readonly id = 'dataforseo';
  readonly #f: FetchFn;
  constructor(
    private readonly c: {
      login: string;
      password: string;
      fetch?: FetchFn;
      baseUrl?: string;
      location?: number;
    },
  ) {
    this.#f = c.fetch ?? fetch;
  }
  #auth() {
    return {
      authorization: `Basic ${Buffer.from(`${this.c.login}:${this.c.password}`).toString('base64')}`,
      'content-type': 'application/json',
    };
  }
  async #post<R>(path: string, body: unknown): Promise<R[]> {
    const r = await json<{ status_code: number; tasks?: D4sTask<R>[] }>(
      'dataforseo',
      this.#f,
      `${this.c.baseUrl ?? 'https://api.dataforseo.com'}${path}`,
      { method: 'POST', headers: this.#auth(), body: JSON.stringify(body) },
    );
    const t = r.tasks?.[0];
    if (!t || t.status_code !== 20000)
      throw new SeoDataError('dataforseo', `task_${t?.status_code ?? r.status_code}`);
    return t.result ?? [];
  }
  async volumes(keywords: string[], language: string): Promise<KeywordVolume[]> {
    const list = [...new Set(keywords.map((k) => k.trim().toLowerCase()).filter(Boolean))].slice(0, 1000);
    if (!list.length) return [];
    const rows = await this.#post<{
      keyword: string;
      search_volume: number | null;
      competition: string | null;
      cpc: number | null;
      monthly_searches?: { search_volume: number }[] | null;
    }>('/v3/keywords_data/google_ads/search_volume/live', [
      { keywords: list, location_code: this.c.location ?? CAMEROON_LOCATION, language_code: language },
    ]);
    return rows.map((r) => ({
      keyword: r.keyword,
      volume: r.search_volume,
      competition: r.competition,
      cpcUsd: r.cpc,
      trend: (r.monthly_searches ?? [])
        .slice(0, 12)
        .reverse()
        .map((m) => m.search_volume),
    }));
  }
  async position(keyword: string, domain: string, language: string): Promise<SerpPosition> {
    const res = await this.#post<{
      items?: { type: string; rank_group: number; domain?: string; url?: string }[] | null;
      datetime?: string;
    }>('/v3/serp/google/organic/live/advanced', [
      { keyword, location_code: this.c.location ?? CAMEROON_LOCATION, language_code: language, depth: 100 },
    ]);
    const host = domain
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .replace(/\/.*$/, '')
      .toLowerCase();
    const hit = (res[0]?.items ?? []).find(
      (i) => i.type === 'organic' && (i.domain ?? '').replace(/^www\./, '').toLowerCase() === host,
    );
    return {
      keyword,
      position: hit?.rank_group ?? null,
      url: hit?.url ?? null,
      checkedAt: res[0]?.datetime ?? new Date().toISOString(),
    };
  }
}

export interface PageSpeed {
  url: string;
  performance: number | null;
  lcpMs: number | null;
  cls: number | null;
  inpMs: number | null;
}

export async function pageSpeed(
  url: string,
  key: string,
  f: FetchFn = fetch,
  base = 'https://www.googleapis.com',
): Promise<PageSpeed> {
  const q = new URLSearchParams({ url, strategy: 'mobile', category: 'performance', key });
  const r = await json<{
    lighthouseResult?: {
      categories?: { performance?: { score: number | null } };
      audits?: Record<string, { numericValue?: number }>;
    };
    loadingExperience?: { metrics?: Record<string, { percentile?: number }> };
  }>('pagespeed', f, `${base}/pagespeedonline/v5/runPagespeed?${q}`, { method: 'GET' });
  const a = r.lighthouseResult?.audits ?? {};
  const score = r.lighthouseResult?.categories?.performance?.score;
  return {
    url,
    performance: typeof score === 'number' ? Math.round(score * 100) : null,
    lcpMs: a['largest-contentful-paint']?.numericValue ?? null,
    cls: a['cumulative-layout-shift']?.numericValue ?? null,
    inpMs: r.loadingExperience?.metrics?.INTERACTION_TO_NEXT_PAINT_MS?.percentile ?? null,
  };
}

export interface SearchRow {
  query: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export async function searchConsole(
  site: string,
  token: string,
  range: { from: string; to: string },
  f: FetchFn = fetch,
  base = 'https://www.googleapis.com',
): Promise<SearchRow[]> {
  const r = await json<{
    rows?: { keys: string[]; clicks: number; impressions: number; ctr: number; position: number }[];
  }>('search_console', f, `${base}/webmasters/v3/sites/${encodeURIComponent(site)}/searchAnalytics/query`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ startDate: range.from, endDate: range.to, dimensions: ['query'], rowLimit: 250 }),
  });
  return (r.rows ?? []).map((x) => ({
    query: x.keys[0] ?? '',
    clicks: x.clicks,
    impressions: x.impressions,
    ctr: x.ctr,
    position: Math.round(x.position * 10) / 10,
  }));
}

/** Sandbox keyword source: stable sample numbers derived from the keyword text. Marked "sample" in the UI. */
/** Live mode without a keyword data account: every lookup is refused, so no sample numbers can appear as real data. */
export class UnconfiguredKeywords implements KeywordSource {
  readonly id = 'unconfigured';
  volumes(): Promise<KeywordVolume[]> {
    return Promise.reject(
      new Error('keyword data is not configured (DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD)'),
    );
  }
  position(): Promise<SerpPosition> {
    return Promise.reject(
      new Error('keyword data is not configured (DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD)'),
    );
  }
}

export class SandboxKeywords implements KeywordSource {
  readonly id = 'sandbox';
  #h(s: string) {
    let h = 2166136261;
    for (const ch of s) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
    return h;
  }
  async volumes(keywords: string[]): Promise<KeywordVolume[]> {
    return [...new Set(keywords.map((k) => k.trim().toLowerCase()).filter(Boolean))].map((k) => {
      const h = this.#h(k);
      const v = 10 * (1 + (h % 240));
      return {
        keyword: k,
        volume: v,
        competition: ['LOW', 'MEDIUM', 'HIGH'][h % 3]!,
        cpcUsd: Math.round((h % 90) + 5) / 100,
        trend: Array.from({ length: 12 }, (_, i) => Math.max(0, Math.round(v * (0.8 + ((h >> i) % 5) / 10)))),
      };
    });
  }
  async position(keyword: string): Promise<SerpPosition> {
    const h = this.#h(keyword);
    return {
      keyword,
      position: h % 7 === 0 ? null : 1 + (h % 40),
      url: null,
      checkedAt: new Date().toISOString(),
    };
  }
}
