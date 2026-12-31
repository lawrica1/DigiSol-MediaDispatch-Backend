import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  audit,
  crawl,
  DataForSeo,
  fixtureSiteFetch,
  FIXTURE_ORIGIN,
  healthScore,
  napConsistency,
  normUrl,
  pageSpeed,
  parsePage,
  rankChange,
  SandboxKeywords,
  scoreCaption,
  searchConsole,
  SeoDataError,
  summarise,
  type FetchFn,
} from '../src/index.js';

const expected = JSON.parse(
  readFileSync(new URL('../fixtures/site/expected.json', import.meta.url), 'utf8'),
) as { pages: number; issues: { code: string; url: string }[] };

describe('crawler on the fixture website', () => {
  it('finds every seeded issue and nothing else', async () => {
    const c = await crawl(`${FIXTURE_ORIGIN}/`, { fetch: fixtureSiteFetch() });
    const found = audit(c)
      .map((i) => `${i.code} ${i.url.replace(FIXTURE_ORIGIN, '')}`)
      .sort();
    const want = expected.issues.map((i) => `${i.code} ${i.url}`).sort();
    expect(found).toEqual(want);
    expect(c.pages).toHaveLength(expected.pages);
    expect(c.robotsFound).toBe(true);
    expect(c.sitemap).toEqual({ found: true, urls: 6 });
    expect(c.blockedByRobots).toEqual([`${FIXTURE_ORIGIN}/admin/`]);
    expect(c.redirectChains).toContainEqual([
      `${FIXTURE_ORIGIN}/old-offers`,
      `${FIXTURE_ORIGIN}/offers-2025`,
      `${FIXTURE_ORIGIN}/offers`,
    ]);
    const s = summarise(audit(c));
    expect(s.errors + s.warnings + s.notices).toBe(expected.issues.length);
    expect(healthScore(audit(c), c.pages.length)).toBeGreaterThan(0);
  });
  it('respects limits and reports a missing sitemap', async () => {
    const c = await crawl(`${FIXTURE_ORIGIN}/`, { fetch: fixtureSiteFetch(), maxPages: 3 });
    expect(c.pages).toHaveLength(3);
    expect(c.truncated).toBe(true);
    const shallow = await crawl(`${FIXTURE_ORIGIN}/about`, {
      fetch: fixtureSiteFetch(),
      maxDepth: 0,
      maxBytes: 100,
    });
    expect(shallow.pages.length).toBeGreaterThan(0);
    const bare: FetchFn = async (u) =>
      u.startsWith('https://ext.example')
        ? new Response('', { status: 503 })
        : new URL(u).pathname === '/'
          ? new Response(
              '<html lang="en"><head><title>Home page title</title></head><body><h1>x</h1><a href="/gone">g</a><a href="https://ext.example/">e</a></body></html>',
              { headers: { 'content-type': 'text/html' } },
            )
          : u.startsWith('https://ext.example')
            ? new Response('', { status: 503 })
            : new Response('nope', { status: 404, headers: { 'content-type': 'text/plain' } });
    const b = await crawl('https://bare.example/', { fetch: bare, checkExternal: true, delayMs: 1 });
    const codes = audit(b).map((i) => i.code);
    expect(codes).toContain('sitemap_missing');
    expect(codes).toContain('broken_external_link');
    expect(codes).toContain('broken_internal_link');
    expect(codes).toContain('local_business_schema_missing');
    await expect(crawl('ftp://x.example/')).rejects.toThrow(RangeError);
    const down: FetchFn = async () => {
      throw new TypeError('fetch failed');
    };
    const d = await crawl('https://down.example/', { fetch: down, checkExternal: true });
    expect(d.pages).toHaveLength(0);
    expect(d.statuses['https://down.example/']).toBe(0);
  });
  it('parses pages defensively', () => {
    const p = parsePage(
      '<html><head><meta name="Description" content="  a   b "><script type="application/ld+json">[{"@type":["Bakery","Store"]}]</script></head><body><a href="javascript:x">j</a><img alt="x"></body></html>',
      'http://h.example/',
      'http://h.example',
    );
    expect(p.metaDescription).toBe('a b');
    expect(p.jsonLdTypes).toEqual(['Bakery', 'Store']);
    expect(p.links).toEqual([]);
    expect(p.images).toEqual([]);
    expect(p.title).toBeNull();
    // head may be omitted; an inline SVG's <title> is not the page title
    const o = (h: string) => parsePage(h, 'http://h.example/', 'http://h.example').title;
    expect(o('<svg><title>icon</title></svg><title> Page </title>')).toBe('Page');
    expect(o('<body><svg><title>icon</title></svg></body>')).toBeNull();
    expect(normUrl('mailto:a@b.example')).toBeNull();
    expect(normUrl('::bad')).toBeNull();
    expect(normUrl('/x#y', 'https://h.example/')).toBe('https://h.example/x');
    expect(healthScore([], 0)).toBe(0);
    expect(healthScore([], 5)).toBe(100);
  });
});

describe('search data adapters', () => {
  const reply =
    (status: number, body: unknown): FetchFn =>
    async () =>
      new Response(JSON.stringify(body), { status });
  it('reads DataForSEO volumes and SERP positions (recorded shapes)', async () => {
    let sent: { url: string; init?: RequestInit } | null = null;
    const vol = {
      status_code: 20000,
      tasks: [
        {
          status_code: 20000,
          status_message: 'Ok.',
          result: [
            {
              keyword: 'jollof buea',
              search_volume: 320,
              competition: 'LOW',
              cpc: 0.12,
              monthly_searches: [{ search_volume: 400 }, { search_volume: 300 }],
            },
          ],
        },
      ],
    };
    const d = new DataForSeo({
      login: 'l',
      password: 'p',
      fetch: async (url, init) => ((sent = { url, init }), new Response(JSON.stringify(vol))),
    });
    expect(await d.volumes(['Jollof Buea', 'jollof buea ', ''], 'en')).toEqual([
      { keyword: 'jollof buea', volume: 320, competition: 'LOW', cpcUsd: 0.12, trend: [300, 400] },
    ]);
    expect(sent!.url).toBe('https://api.dataforseo.com/v3/keywords_data/google_ads/search_volume/live');
    expect(JSON.parse(String(sent!.init!.body))).toEqual([
      { keywords: ['jollof buea'], location_code: 2120, language_code: 'en' },
    ]);
    expect(await d.volumes([], 'en')).toEqual([]);
    const serp = {
      status_code: 20000,
      tasks: [
        {
          status_code: 20000,
          status_message: 'Ok.',
          result: [
            {
              datetime: '2026-12-12 13:00:00 +00:00',
              items: [
                { type: 'paid', rank_group: 1, domain: 'mboa-foods.demo.example' },
                {
                  type: 'organic',
                  rank_group: 4,
                  domain: 'www.mboa-foods.demo.example',
                  url: 'https://www.mboa-foods.demo.example/menu/',
                },
              ],
            },
          ],
        },
      ],
    };
    const s = new DataForSeo({ login: 'l', password: 'p', fetch: reply(200, serp) });
    expect(await s.position('jollof buea', 'https://mboa-foods.demo.example/', 'en')).toEqual({
      keyword: 'jollof buea',
      position: 4,
      url: 'https://www.mboa-foods.demo.example/menu/',
      checkedAt: '2026-12-12 13:00:00 +00:00',
    });
    const none = new DataForSeo({
      login: 'l',
      password: 'p',
      fetch: reply(200, {
        status_code: 20000,
        tasks: [{ status_code: 20000, status_message: 'Ok', result: null }],
      }),
    });
    expect((await none.position('x', 'a.example', 'fr')).position).toBeNull();
    await expect(
      new DataForSeo({
        login: 'l',
        password: 'p',
        fetch: reply(200, {
          status_code: 20000,
          tasks: [{ status_code: 40501, status_message: 'Invalid', result: null }],
        }),
      }).volumes(['x'], 'en'),
    ).rejects.toMatchObject({ code: 'task_40501' });
    await expect(
      new DataForSeo({ login: 'l', password: 'p', fetch: reply(200, { status_code: 50000 }) }).volumes(
        ['x'],
        'en',
      ),
    ).rejects.toMatchObject({ code: 'task_50000' });
    await expect(
      new DataForSeo({ login: 'l', password: 'p', fetch: reply(401, {}) }).volumes(['x'], 'en'),
    ).rejects.toMatchObject({ code: 'credentials_refused' });
    await expect(
      new DataForSeo({ login: 'l', password: 'p', fetch: reply(429, {}) }).volumes(['x'], 'en'),
    ).rejects.toMatchObject({ code: 'rate_limited' });
    await expect(
      new DataForSeo({ login: 'l', password: 'p', fetch: reply(500, {}) }).volumes(['x'], 'en'),
    ).rejects.toMatchObject({ code: 'http_500' });
    await expect(
      new DataForSeo({
        login: 'l',
        password: 'p',
        fetch: async () => {
          throw new Error('x');
        },
      }).volumes(['x'], 'en'),
    ).rejects.toBeInstanceOf(SeoDataError);
  });
  it('reads PageSpeed Insights and Search Console', async () => {
    const ps = {
      lighthouseResult: {
        categories: { performance: { score: 0.71 } },
        audits: {
          'largest-contentful-paint': { numericValue: 3200 },
          'cumulative-layout-shift': { numericValue: 0.05 },
        },
      },
      loadingExperience: { metrics: { INTERACTION_TO_NEXT_PAINT_MS: { percentile: 180 } } },
    };
    expect(await pageSpeed('https://a.example/', 'key', reply(200, ps))).toEqual({
      url: 'https://a.example/',
      performance: 71,
      lcpMs: 3200,
      cls: 0.05,
      inpMs: 180,
    });
    expect(await pageSpeed('https://a.example/', 'key', reply(200, {}))).toEqual({
      url: 'https://a.example/',
      performance: null,
      lcpMs: null,
      cls: null,
      inpMs: null,
    });
    const gsc = {
      rows: [{ keys: ['jollof buea'], clicks: 12, impressions: 300, ctr: 0.04, position: 7.345 }],
    };
    expect(
      await searchConsole(
        'sc-domain:a.example',
        'tok',
        { from: '2026-11-01', to: '2026-11-30' },
        reply(200, gsc),
      ),
    ).toEqual([{ query: 'jollof buea', clicks: 12, impressions: 300, ctr: 0.04, position: 7.3 }]);
    expect(await searchConsole('s', 't', { from: 'a', to: 'b' }, reply(200, {}))).toEqual([]);
  });
  it('sandbox keyword numbers are stable', async () => {
    const s = new SandboxKeywords();
    const a = await s.volumes(['Jollof Buea', 'jollof buea']);
    expect(a).toHaveLength(1);
    expect(a).toEqual(await s.volumes(['jollof buea']));
    expect(a[0]!.trend).toHaveLength(12);
    expect(await s.position('jollof buea')).toMatchObject({ keyword: 'jollof buea' });
  });
});

describe('social search, local SEO and ranks', () => {
  it('scores a caption for in-app search', () => {
    const good = scoreCaption({
      caption:
        'Jollof rice in Buea, fresh every morning. Order on WhatsApp today. #JollofRice #Buea #Cameroon #Food',
      platform: 'instagram',
      keyword: 'jollof rice',
      altText: 'A bowl of jollof rice',
      location: 'Buea',
    });
    expect(good.score).toBe(100);
    const weak = scoreCaption({ caption: 'Nice day', platform: 'tiktok', keyword: 'jollof' });
    expect(weak.score).toBe(0);
    expect(weak.checks.find((c) => c.id === 'hashtag_count')!.ok).toBe(false);
    expect(scoreCaption({ caption: 'x', platform: 'unknown', keyword: '' }).hashtagRange).toEqual([0, 5]);
  });
  it('treats a keyword as plain text, never as a pattern', () => {
    const check = (caption: string, keyword: string) =>
      scoreCaption({ caption, platform: 'instagram', keyword }).checks.find(
        (c) => c.id === 'keyword_hashtag',
      )!.ok;
    expect(() => check('Price (in XAF) today #C++', 'c++')).not.toThrow();
    expect(check('Learn #C++ in Buea', 'c++')).toBe(true);
    expect(check('Learn #Cxx in Buea', 'c.+')).toBe(false);
    expect(check('#JollofRiceBuea', 'jollof rice')).toBe(false);
    expect(check('#JollofRice!', 'jollof rice')).toBe(true);
  });
  it('checks name, address and phone consistency', () => {
    const r = napConsistency([
      {
        source: 'website',
        name: 'Mboa Foods SARL',
        address: 'Molyko, Buea',
        phone: '+237 600 000 001',
        hours: 'Mo-Sa 08:00-20:00',
      },
      { source: 'google_business', name: 'Mboa Foods', address: 'Molyko - Buéa', phone: '600000001' },
      {
        source: 'branch:limbe',
        name: 'Mboa Food',
        address: 'Down Beach, Limbe',
        phone: '+237600000002',
        hours: 'x',
      },
    ]);
    expect(r.consistent).toBe(false);
    expect(r.fields).toEqual({ name: false, address: false, phone: false });
    expect(r.differences.map((d) => `${d.source}:${d.field}`)).toEqual([
      'branch:limbe:name',
      'branch:limbe:address',
      'branch:limbe:phone',
    ]);
    expect(r.missingHours).toEqual(['google_business']);
    expect(napConsistency([]).consistent).toBe(true);
    expect(rankChange(8, 3)).toBe(5);
    expect(rankChange(null, 3)).toBeNull();
  });
});
