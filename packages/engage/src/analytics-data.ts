/**
 * Analytics queries and the report model, shared by the API (screens, CSV) and the worker (scheduled PDF/XLSX).
 *
 * How metrics are stored by the insight sync:
 * - account rows (post_version_id IS NULL) hold one value per channel per day, so they add up across days;
 *   `followers` is the net gain that day;
 * - post rows hold the post's lifetime value at the time of the sync, so the latest (largest) value counts once.
 */
import {
  change,
  byPlatform,
  totals,
  type MetricRow,
  type ReportModel,
  type ReportTable,
  type Totals,
} from './reports.js';

/** The part of a Prisma transaction these queries use (tagged-template raw SQL, parameters bound by Prisma). */
export interface RawTx {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): PromiseLike<T>;
}

const DAY = 86_400_000;
const d0 = (s: string) => new Date(`${s}T00:00:00Z`);
const next = (s: string) => new Date(d0(s).getTime() + DAY);
const iso = (d: Date) => d.toISOString().slice(0, 10);

/** The period of the same length just before [from, to]. */
export function previousPeriod(from: string, to: string): { from: string; to: string } {
  const days = Math.round((d0(to).getTime() - d0(from).getTime()) / DAY) + 1;
  return {
    from: iso(new Date(d0(from).getTime() - days * DAY)),
    to: iso(new Date(d0(from).getTime() - DAY)),
  };
}

export async function accountRows(
  tx: RawTx,
  workspaceId: string,
  from: string,
  to: string,
  channelId?: string,
): Promise<MetricRow[]> {
  const rows = await tx.$queryRaw<{ day: string; platform: string; name: string; value: number }[]>`
    SELECT to_char(date_trunc('day', m.time AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day, c.platform::text AS platform, m.name, sum(m.value)::float AS value
      FROM metrics m JOIN channels c ON c.id = m.channel_id
     WHERE c.workspace_id = ${workspaceId}::uuid AND m.post_version_id IS NULL
       AND m.time >= ${d0(from)} AND m.time < ${next(to)}
       AND (${channelId ?? null}::uuid IS NULL OR m.channel_id = ${channelId ?? null}::uuid)
     GROUP BY 1, 2, 3`;
  return rows.map((r) => ({ day: r.day, platform: r.platform, name: r.name, value: r.value }));
}

export interface PostPerf {
  postVersionId: string;
  postId: string;
  title: string;
  platform: string;
  channelName: string;
  publishedAt: Date;
  campaignId: string | null;
  url: string | null;
  views: number;
  engagements: number;
  clicks: number;
  rate: number | null;
}

export async function postRows(
  tx: RawTx,
  workspaceId: string,
  from: string,
  to: string,
  o: { campaignId?: string | undefined; platform?: string | undefined; limit?: number | undefined } = {},
): Promise<PostPerf[]> {
  const rows = await tx.$queryRaw<
    {
      id: string;
      post_id: string;
      title: string;
      platform: string;
      channel_name: string;
      published_at: Date;
      campaign_id: string | null;
      url: string | null;
      views: number;
      engagements: number;
      clicks: number;
    }[]
  >`
    SELECT pv.id, pv.master_post_id AS post_id, coalesce(mp.title, left(mp.body, 80)) AS title, pv.platform::text AS platform,
           ch.name AS channel_name, pv.published_at, mp.campaign_id, pv.external_url AS url,
           coalesce(max(m.value) FILTER (WHERE m.name = 'views'), 0)::float AS views,
           coalesce(max(m.value) FILTER (WHERE m.name = 'engagements'), 0)::float AS engagements,
           coalesce(max(m.value) FILTER (WHERE m.name = 'clicks'), 0)::float AS clicks
      FROM post_versions pv
      JOIN master_posts mp ON mp.id = pv.master_post_id
      JOIN channels ch ON ch.id = pv.channel_id
      LEFT JOIN metrics m ON m.post_version_id = pv.id
     WHERE mp.workspace_id = ${workspaceId}::uuid AND pv.published_at >= ${d0(from)} AND pv.published_at < ${next(to)}
       AND (${o.campaignId ?? null}::uuid IS NULL OR mp.campaign_id = ${o.campaignId ?? null}::uuid)
       AND (${o.platform ?? null}::text IS NULL OR pv.platform::text = ${o.platform ?? null}::text)
     GROUP BY pv.id, mp.id, ch.id
     ORDER BY views DESC, pv.published_at DESC
     LIMIT ${Math.min(o.limit ?? 200, 1000)}`;
  return rows.map((r) => ({
    postVersionId: r.id,
    postId: r.post_id,
    title: r.title,
    platform: r.platform,
    channelName: r.channel_name,
    publishedAt: r.published_at,
    campaignId: r.campaign_id,
    url: r.url,
    views: r.views,
    engagements: r.engagements,
    clicks: r.clicks,
    rate: r.views > 0 ? r.engagements / r.views : null,
  }));
}

/** Totals of a set of posts (each post's latest value counts once). */
export function postTotals(posts: PostPerf[]): Totals {
  const views = posts.reduce((s, p) => s + p.views, 0);
  const engagements = posts.reduce((s, p) => s + p.engagements, 0);
  return {
    views,
    engagements,
    clicks: posts.reduce((s, p) => s + p.clicks, 0),
    followersGained: 0,
    engagementRate: views > 0 ? engagements / views : null,
  };
}

export async function spendByCampaign(tx: RawTx, workspaceId: string, from: string, to: string) {
  return tx.$queryRaw<{ campaign_id: string | null; currency: string; amount: number }[]>`
    SELECT campaign_id, currency, sum(amount_minor)::float AS amount FROM ad_spend_entries
     WHERE workspace_id = ${workspaceId}::uuid AND date >= ${d0(from)} AND date <= ${d0(to)}
     GROUP BY campaign_id, currency`;
}

// ── Report model ─────────────────────────────────────────────────────────────────────────────────────────────────

export const REPORT_SECTIONS = ['overview', 'by_platform', 'top_posts', 'by_campaign'] as const;
export type ReportSection = (typeof REPORT_SECTIONS)[number];

export interface ReportDefinition {
  sections: ReportSection[];
  /** last_7, last_28, last_month, custom */
  period: {
    preset: 'last_7' | 'last_28' | 'last_month' | 'custom';
    from?: string | undefined;
    to?: string | undefined;
  };
  campaignId?: string | undefined;
  platform?: string | undefined;
}

/** Resolves a preset to dates, in UTC days ending yesterday (today's numbers are still arriving). */
export function resolvePeriod(p: ReportDefinition['period'], now: Date): { from: string; to: string } {
  const today = d0(iso(now));
  const yesterday = new Date(today.getTime() - DAY);
  if (p.preset === 'custom' && p.from && p.to) return { from: p.from, to: p.to };
  if (p.preset === 'last_month') {
    const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0));
    return { from: iso(first), to: iso(last) };
  }
  const days = p.preset === 'last_7' ? 7 : 28;
  return { from: iso(new Date(yesterday.getTime() - (days - 1) * DAY)), to: iso(yesterday) };
}

const L = {
  en: {
    title: 'Social media report',
    views: 'Views',
    engagements: 'Engagements',
    rate: 'Engagement rate',
    clicks: 'Link clicks',
    followers: 'New followers',
    vsPrev: 'vs previous period',
    platform: 'Platform',
    post: 'Post',
    channel: 'Channel',
    published: 'Published',
    campaign: 'Campaign',
    spend: 'Ad spend',
    byPlatform: 'By platform',
    topPosts: 'Top posts',
    byCampaign: 'By campaign',
    none: 'No campaign',
    note: 'Facebook counts media views instead of reach since 15 June 2026. Post figures are lifetime totals at the time of the last sync.',
  },
  fr: {
    title: 'Rapport réseaux sociaux',
    views: 'Vues',
    engagements: 'Interactions',
    rate: "Taux d'interaction",
    clicks: 'Clics sur lien',
    followers: 'Nouveaux abonnés',
    vsPrev: 'vs période précédente',
    platform: 'Plateforme',
    post: 'Publication',
    channel: 'Canal',
    published: 'Publié',
    campaign: 'Campagne',
    spend: 'Dépenses pub',
    byPlatform: 'Par plateforme',
    topPosts: 'Meilleures publications',
    byCampaign: 'Par campagne',
    none: 'Sans campagne',
    note: 'Depuis le 15 juin 2026, Facebook compte les vues de médias au lieu de la portée. Les chiffres des publications sont cumulés à la dernière synchronisation.',
  },
} as const;

export async function buildReportModel(
  tx: RawTx,
  p: {
    workspaceId: string;
    workspaceName: string;
    name?: string | undefined;
    def: ReportDefinition;
    locale: 'en' | 'fr';
    currency: string;
    now: Date;
    campaigns: Map<string, string>;
  },
): Promise<ReportModel> {
  const t = L[p.locale];
  const { from, to } = resolvePeriod(p.def.period, p.now);
  const prev = previousPeriod(from, to);
  const [cur, before, posts, spend] = await Promise.all([
    accountRows(tx, p.workspaceId, from, to),
    accountRows(tx, p.workspaceId, prev.from, prev.to),
    postRows(tx, p.workspaceId, from, to, {
      campaignId: p.def.campaignId,
      platform: p.def.platform,
      limit: 500,
    }),
    spendByCampaign(tx, p.workspaceId, from, to),
  ]);
  const filtered = (rows: MetricRow[]) =>
    p.def.platform ? rows.filter((r) => r.platform === p.def.platform) : rows;
  const a = p.def.campaignId ? postTotals(posts) : totals(filtered(cur));
  const b = totals(filtered(before));
  const fmtN = (n: number) =>
    new Intl.NumberFormat(p.locale === 'fr' ? 'fr-FR' : 'en-GB').format(Math.round(n));
  const pct = (n: number | null) =>
    n === null
      ? '–'
      : new Intl.NumberFormat(p.locale === 'fr' ? 'fr-FR' : 'en-GB', {
          style: 'percent',
          maximumFractionDigits: 1,
        }).format(n);
  const chg = (x: number, y: number) => {
    const c = change(x, y);
    return c === null || p.def.campaignId ? undefined : `${c >= 0 ? '+' : ''}${pct(c)} ${t.vsPrev}`;
  };
  const tables: ReportTable[] = [];
  if (p.def.sections.includes('by_platform'))
    tables.push({
      title: t.byPlatform,
      columns: [
        { key: 'platform', label: t.platform },
        { key: 'views', label: t.views, kind: 'number' },
        { key: 'engagements', label: t.engagements, kind: 'number' },
        { key: 'rate', label: t.rate, kind: 'percent' },
        { key: 'clicks', label: t.clicks, kind: 'number' },
        { key: 'followers', label: t.followers, kind: 'number' },
      ],
      rows: byPlatform(filtered(cur)).map((g) => ({
        platform: g.platform,
        views: g.totals.views,
        engagements: g.totals.engagements,
        rate: g.totals.engagementRate,
        clicks: g.totals.clicks,
        followers: g.totals.followersGained,
      })),
    });
  if (p.def.sections.includes('top_posts'))
    tables.push({
      title: t.topPosts,
      columns: [
        { key: 'title', label: t.post },
        { key: 'platform', label: t.platform },
        { key: 'published', label: t.published, kind: 'date' },
        { key: 'views', label: t.views, kind: 'number' },
        { key: 'engagements', label: t.engagements, kind: 'number' },
        { key: 'rate', label: t.rate, kind: 'percent' },
      ],
      rows: posts.slice(0, 20).map((x) => ({
        title: x.title,
        platform: x.platform,
        published: iso(x.publishedAt),
        views: x.views,
        engagements: x.engagements,
        rate: x.rate,
      })),
    });
  if (p.def.sections.includes('by_campaign')) {
    const ids = [...new Set(posts.map((x) => x.campaignId))];
    tables.push({
      title: t.byCampaign,
      columns: [
        { key: 'campaign', label: t.campaign },
        { key: 'posts', label: t.post, kind: 'number' },
        { key: 'views', label: t.views, kind: 'number' },
        { key: 'engagements', label: t.engagements, kind: 'number' },
        { key: 'spend', label: t.spend, kind: 'money' },
      ],
      rows: ids.map((id) => {
        const ps = posts.filter((x) => x.campaignId === id);
        const tt = postTotals(ps);
        return {
          campaign: id ? (p.campaigns.get(id) ?? '') : t.none,
          posts: ps.length,
          views: tt.views,
          engagements: tt.engagements,
          spend: spend
            .filter((s) => s.campaign_id === id && s.currency === p.currency)
            .reduce((n, s) => n + s.amount, 0),
        };
      }),
    });
  }
  return {
    title: p.name ?? t.title,
    subtitle: p.def.campaignId ? (p.campaigns.get(p.def.campaignId) ?? '') : (p.def.platform ?? ''),
    workspace: p.workspaceName,
    period: { from, to },
    generatedAt: p.now,
    locale: p.locale,
    currency: p.currency,
    kpis: p.def.sections.includes('overview')
      ? [
          {
            label: t.views,
            value: fmtN(a.views),
            ...(chg(a.views, b.views) ? { change: chg(a.views, b.views)! } : {}),
          },
          {
            label: t.engagements,
            value: fmtN(a.engagements),
            ...(chg(a.engagements, b.engagements) ? { change: chg(a.engagements, b.engagements)! } : {}),
          },
          { label: t.rate, value: pct(a.engagementRate) },
          { label: t.clicks, value: fmtN(a.clicks) },
          ...(p.def.campaignId ? [] : [{ label: t.followers, value: fmtN(a.followersGained) }]),
        ]
      : [],
    tables,
    notes: [t.note],
  };
}
