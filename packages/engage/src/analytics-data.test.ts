import { describe, expect, it } from 'vitest';
import { buildReportModel, postTotals, previousPeriod, resolvePeriod, type RawTx } from './analytics-data.js';
import { reportHtml, tableCsv } from './reports.js';

const now = new Date('2026-12-12T09:00:00Z');

function fakeTx(): RawTx {
  return {
    $queryRaw<T>(q: TemplateStringsArray): PromiseLike<T> {
      const sql = q.join('?');
      if (sql.includes('post_version_id IS NULL')) {
        // account rows: two days, two platforms
        return Promise.resolve([
          { day: '2026-12-01', platform: 'facebook', name: 'views', value: 1000 },
          { day: '2026-12-01', platform: 'facebook', name: 'engagements', value: 50 },
          { day: '2026-12-02', platform: 'instagram', name: 'views', value: 500 },
          { day: '2026-12-02', platform: 'instagram', name: 'followers', value: 12 },
        ] as T);
      }
      if (sql.includes('FROM post_versions')) {
        return Promise.resolve([
          {
            id: 'v1',
            post_id: 'p1',
            title: 'Promo',
            platform: 'facebook',
            channel_name: 'Mboa FB',
            published_at: new Date('2026-12-02T10:00:00Z'),
            campaign_id: 'c1',
            url: null,
            views: 800,
            engagements: 40,
            clicks: 9,
          },
          {
            id: 'v2',
            post_id: 'p2',
            title: '=cmd()',
            platform: 'instagram',
            channel_name: 'Mboa IG',
            published_at: new Date('2026-12-03T10:00:00Z'),
            campaign_id: null,
            url: null,
            views: 0,
            engagements: 0,
            clicks: 0,
          },
        ] as T);
      }
      return Promise.resolve([{ campaign_id: 'c1', currency: 'XAF', amount: 25000 }] as T);
    },
  };
}

describe('analytics data', () => {
  it('computes periods', () => {
    expect(previousPeriod('2026-12-01', '2026-12-07')).toEqual({ from: '2026-11-24', to: '2026-11-30' });
    expect(resolvePeriod({ preset: 'last_7' }, now)).toEqual({ from: '2026-12-05', to: '2026-12-11' });
    expect(resolvePeriod({ preset: 'last_28' }, now)).toEqual({ from: '2026-11-14', to: '2026-12-11' });
    expect(resolvePeriod({ preset: 'last_month' }, now)).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(resolvePeriod({ preset: 'custom', from: '2026-10-01', to: '2026-10-31' }, now)).toEqual({
      from: '2026-10-01',
      to: '2026-10-31',
    });
  });

  it('adds up post totals once per post', () => {
    const t = postTotals([
      { views: 100, engagements: 10, clicks: 1 } as never,
      { views: 0, engagements: 0, clicks: 0 } as never,
    ]);
    expect(t).toMatchObject({ views: 100, engagements: 10, clicks: 1, engagementRate: 0.1 });
    expect(postTotals([]).engagementRate).toBeNull();
  });

  it('builds a report model with sections, KPIs and safe cells', async () => {
    const m = await buildReportModel(fakeTx(), {
      workspaceId: 'w',
      workspaceName: 'Mboa Foods SARL',
      def: {
        sections: ['overview', 'by_platform', 'top_posts', 'by_campaign'],
        period: { preset: 'last_28' },
      },
      locale: 'fr',
      currency: 'XAF',
      now,
      campaigns: new Map([['c1', 'Fête des mères']]),
    });
    expect(m.title).toBe('Rapport réseaux sociaux');
    expect(m.kpis.map((k) => k.label)).toContain('Nouveaux abonnés');
    expect(m.tables.map((t) => t.title)).toEqual([
      'Par plateforme',
      'Meilleures publications',
      'Par campagne',
    ]);
    const camp = m.tables[2]!;
    expect(camp.rows.find((r) => r.campaign === 'Fête des mères')).toMatchObject({
      posts: 1,
      views: 800,
      spend: 25000,
    });
    expect(camp.rows.find((r) => r.campaign === 'Sans campagne')).toBeTruthy();
    // formula-looking titles are neutralised in CSV
    expect(tableCsv(m.tables[1]!)).toContain("'=cmd()");
    expect(reportHtml(m)).toContain('Mboa Foods SARL');
  });

  it('a campaign report uses post totals and skips period change', async () => {
    const m = await buildReportModel(fakeTx(), {
      workspaceId: 'w',
      workspaceName: 'W',
      name: 'Campaign',
      def: { sections: ['overview'], period: { preset: 'last_7' }, campaignId: 'c1' },
      locale: 'en',
      currency: 'XAF',
      now,
      campaigns: new Map([['c1', 'Promo']]),
    });
    expect(m.subtitle).toBe('Promo');
    expect(m.kpis.find((k) => k.label === 'Views')).toMatchObject({ value: '800' });
    expect(m.kpis.some((k) => k.change)).toBe(false);
    expect(m.tables).toEqual([]);
  });
});
