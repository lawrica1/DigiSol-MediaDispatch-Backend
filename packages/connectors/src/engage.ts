/**
 * Engagement adapters (3.4): post and account insights, inbox items (comments, messages, mentions) and replies.
 * Kept apart from publishing so each platform module stays focused. Versions and limits follow the 3.4 research:
 * Meta Graph v26 (Facebook reach metrics replaced by media views since 15 Jun 2026), LinkedIn 202605, YouTube Data
 * and Analytics APIs (a reply costs 50 quota units), X pay-per-use reads. TikTok comments are not offered (F8).
 */
import { ConnectorError } from './errors.js';
import { call, type CallOptions } from './http.js';
import { graph } from './platforms/meta.js';
import { LINKEDIN_VERSION } from './platforms/linkedin.js';
import type { ChannelAuth, ConnectorContext, PlatformId } from './types.js';

export interface MetricSample {
  /** Day (UTC midnight) or exact time of the sample. */
  time: Date;
  /** External post id, when the sample belongs to one post. */
  externalPostId?: string;
  name: 'views' | 'reach' | 'engagements' | 'clicks' | 'followers' | 'video_views' | 'comments' | 'shares';
  value: number;
}

export interface InboxItem {
  kind: 'comment' | 'direct_message' | 'whatsapp' | 'mention' | 'review';
  /** Groups messages: a comment thread (top-level comment id) or a conversation id. */
  threadId: string;
  /** The post or object the comment is on. */
  objectId?: string;
  externalId: string;
  authorName: string;
  /** Platform user id of the author (to reply in DMs). */
  authorId?: string;
  text: string;
  sentAt: Date;
  /** True when the business account wrote it (shown as outbound). */
  fromBusiness: boolean;
}

export interface ReplyRequest {
  kind: InboxItem['kind'];
  threadId: string;
  /** Comment to answer (comments, mentions) or recipient id (messages). */
  replyTo: string;
  text: string;
  /** WhatsApp outside the 24-hour window: an approved template. */
  template?: { name: string; language: string };
  /** Instagram/Messenger after 24 hours: the human-agent tag. */
  humanAgent?: boolean;
}

export interface EngageAdapter {
  insights?(
    auth: ChannelAuth,
    ctx: ConnectorContext,
    q: { since: Date; until: Date; posts: string[] },
  ): Promise<MetricSample[]>;
  inbox?(auth: ChannelAuth, ctx: ConnectorContext, q: { since: Date; posts: string[] }): Promise<InboxItem[]>;
  reply?(auth: ChannelAuth, ctx: ConnectorContext, r: ReplyRequest): Promise<{ externalId: string }>;
}

const day = (s: string) => new Date(`${s.slice(0, 10)}T00:00:00Z`);
const unixS = (d: Date) => Math.floor(d.getTime() / 1000);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

// ── Meta: Facebook Pages ─────────────────────────────────────────────────────────────────────────────────────────

interface InsightValues {
  data?: { name: string; values?: { value: unknown; end_time?: string }[] }[];
}
interface Paged<T> {
  data?: T[];
}
interface FbComment {
  id: string;
  message?: string;
  created_time: string;
  from?: { id: string; name: string };
}
interface FbConversation {
  id: string;
  messages?: {
    data?: {
      id: string;
      message?: string;
      created_time: string;
      from?: { id: string; name?: string; username?: string };
    }[];
  };
}

const FB_PAGE_METRICS: Record<string, MetricSample['name']> = {
  page_total_media_view_unique: 'views',
  page_post_engagements: 'engagements',
  page_daily_follows_unique: 'followers',
};
const FB_POST_METRICS: Record<string, MetricSample['name']> = {
  post_total_media_view_unique: 'views',
  post_clicks: 'clicks',
  post_reactions_by_type_total: 'engagements',
};

function insightSamples(
  body: InsightValues,
  map: Record<string, MetricSample['name']>,
  post?: string,
): MetricSample[] {
  const out: MetricSample[] = [];
  for (const m of body.data ?? []) {
    const name = map[m.name];
    if (!name) continue;
    for (const v of m.values ?? []) {
      const value =
        typeof v.value === 'object' && v.value !== null
          ? Object.values(v.value as Record<string, number>).reduce((a, b) => a + num(b), 0)
          : num(v.value);
      out.push({
        time: v.end_time ? day(v.end_time) : new Date(),
        name,
        value,
        ...(post ? { externalPostId: post } : {}),
      });
    }
  }
  return out;
}

async function metaMessages(
  platform: 'facebook' | 'instagram',
  auth: ChannelAuth,
  ctx: ConnectorContext,
  since: Date,
): Promise<InboxItem[]> {
  const fields = 'messages.limit(20){id,message,created_time,from}';
  const r = await graph<Paged<FbConversation>>(
    platform,
    ctx,
    `/${auth.externalAccountId}/conversations?platform=${platform === 'facebook' ? 'messenger' : 'instagram'}&fields=${encodeURIComponent(fields)}&limit=25`,
    auth.accessToken,
  );
  const out: InboxItem[] = [];
  for (const c of r.data.data ?? [])
    for (const m of c.messages?.data ?? []) {
      const sentAt = new Date(m.created_time);
      if (sentAt < since) continue;
      const mine = m.from?.id === auth.externalAccountId;
      out.push({
        kind: 'direct_message',
        threadId: c.id,
        externalId: m.id,
        authorName: m.from?.name ?? m.from?.username ?? 'Unknown',
        ...(m.from?.id ? { authorId: m.from.id } : {}),
        text: m.message ?? '',
        sentAt,
        fromBusiness: mine,
      });
    }
  return out;
}

function commentItems(
  objectId: string,
  list: FbComment[],
  business: string,
  since: Date,
  parent?: string,
): InboxItem[] {
  return list
    .filter((c) => new Date(c.created_time) >= since)
    .map((c) => ({
      kind: 'comment' as const,
      threadId: parent ?? c.id,
      objectId,
      externalId: c.id,
      authorName: c.from?.name ?? 'Unknown',
      ...(c.from?.id ? { authorId: c.from.id } : {}),
      text: c.message ?? '',
      sentAt: new Date(c.created_time),
      fromBusiness: c.from?.id === business,
    }));
}

const facebook: EngageAdapter = {
  async insights(auth, ctx, q) {
    const range = `period=day&since=${unixS(q.since)}&until=${unixS(q.until)}`;
    const page = await graph<InsightValues>(
      'facebook',
      ctx,
      `/${auth.externalAccountId}/insights?metric=${Object.keys(FB_PAGE_METRICS).join(',')}&${range}`,
      auth.accessToken,
    );
    const out = insightSamples(page.data, FB_PAGE_METRICS);
    for (const id of q.posts.slice(0, 50)) {
      const r = await graph<InsightValues>(
        'facebook',
        ctx,
        `/${id}/insights?metric=${Object.keys(FB_POST_METRICS).join(',')}`,
        auth.accessToken,
      );
      out.push(...insightSamples(r.data, FB_POST_METRICS, id).map((s) => ({ ...s, time: q.until })));
    }
    return out;
  },
  async inbox(auth, ctx, q) {
    const out: InboxItem[] = [];
    for (const id of q.posts.slice(0, 50)) {
      const r = await graph<Paged<FbComment & { comments?: Paged<FbComment> }>>(
        'facebook',
        ctx,
        `/${id}/comments?fields=${encodeURIComponent('id,message,created_time,from,comments{id,message,created_time,from}')}&filter=toplevel&order=reverse_chronological&limit=50`,
        auth.accessToken,
      );
      for (const c of r.data.data ?? []) {
        out.push(...commentItems(id, [c], auth.externalAccountId, q.since));
        out.push(...commentItems(id, c.comments?.data ?? [], auth.externalAccountId, q.since, c.id));
      }
    }
    out.push(...(await metaMessages('facebook', auth, ctx, q.since)));
    return out;
  },
  async reply(auth, ctx, r) {
    if (r.kind === 'direct_message') {
      const res = await graph<{ message_id: string }>(
        'facebook',
        ctx,
        `/${auth.externalAccountId}/messages`,
        auth.accessToken,
        {
          json: {
            recipient: { id: r.replyTo },
            message: { text: r.text },
            messaging_type: r.humanAgent ? 'MESSAGE_TAG' : 'RESPONSE',
            ...(r.humanAgent ? { tag: 'HUMAN_AGENT' } : {}),
          },
        },
      );
      return { externalId: res.data.message_id };
    }
    const res = await graph<{ id: string }>('facebook', ctx, `/${r.replyTo}/comments`, auth.accessToken, {
      json: { message: r.text },
    });
    return { externalId: res.data.id };
  },
};

// ── Meta: Instagram ──────────────────────────────────────────────────────────────────────────────────────────────

interface IgComment {
  id: string;
  text?: string;
  timestamp: string;
  username?: string;
  from?: { id: string; username: string };
  replies?: Paged<IgComment>;
}
const IG_MEDIA_METRICS: Record<string, MetricSample['name']> = {
  views: 'views',
  reach: 'reach',
  total_interactions: 'engagements',
  shares: 'shares',
  comments: 'comments',
};

function igItems(
  objectId: string,
  list: IgComment[],
  business: string,
  since: Date,
  parent?: string,
): InboxItem[] {
  return list
    .filter((c) => new Date(c.timestamp) >= since)
    .map((c) => ({
      kind: 'comment' as const,
      threadId: parent ?? c.id,
      objectId,
      externalId: c.id,
      authorName: c.from?.username ?? c.username ?? 'Unknown',
      ...(c.from?.id ? { authorId: c.from.id } : {}),
      text: c.text ?? '',
      sentAt: new Date(c.timestamp),
      fromBusiness: c.from?.id === business,
    }));
}

const instagram: EngageAdapter = {
  async insights(auth, ctx, q) {
    const acct = await graph<InsightValues>(
      'instagram',
      ctx,
      `/${auth.externalAccountId}/insights?metric=follower_count&period=day&since=${unixS(q.since)}&until=${unixS(q.until)}`,
      auth.accessToken,
    );
    const out = insightSamples(acct.data, { follower_count: 'followers' });
    for (const id of q.posts.slice(0, 50)) {
      const r = await graph<InsightValues>(
        'instagram',
        ctx,
        `/${id}/insights?metric=${Object.keys(IG_MEDIA_METRICS).join(',')}`,
        auth.accessToken,
      );
      out.push(...insightSamples(r.data, IG_MEDIA_METRICS, id).map((s) => ({ ...s, time: q.until })));
    }
    return out;
  },
  async inbox(auth, ctx, q) {
    const out: InboxItem[] = [];
    for (const id of q.posts.slice(0, 50)) {
      const r = await graph<Paged<IgComment>>(
        'instagram',
        ctx,
        `/${id}/comments?fields=${encodeURIComponent('id,text,timestamp,username,from,replies{id,text,timestamp,username,from}')}&limit=50`,
        auth.accessToken,
      );
      for (const c of r.data.data ?? []) {
        out.push(...igItems(id, [c], auth.externalAccountId, q.since));
        out.push(...igItems(id, c.replies?.data ?? [], auth.externalAccountId, q.since, c.id));
      }
    }
    out.push(...(await metaMessages('instagram', auth, ctx, q.since)));
    return out;
  },
  async reply(auth, ctx, r) {
    if (r.kind === 'direct_message') {
      const res = await graph<{ message_id: string }>(
        'instagram',
        ctx,
        `/${auth.externalAccountId}/messages`,
        auth.accessToken,
        {
          json: {
            recipient: { id: r.replyTo },
            message: { text: r.text },
            ...(r.humanAgent ? { tag: 'HUMAN_AGENT' } : {}),
          },
        },
      );
      return { externalId: res.data.message_id };
    }
    const res = await graph<{ id: string }>('instagram', ctx, `/${r.replyTo}/replies`, auth.accessToken, {
      json: { message: r.text },
    });
    return { externalId: res.data.id };
  },
};

// ── WhatsApp: messages arrive by webhook; replies are text inside 24 h, templates after ─────────────────────────

const whatsapp: EngageAdapter = {
  async reply(auth, ctx, r) {
    const body = r.template
      ? {
          messaging_product: 'whatsapp',
          to: r.replyTo,
          type: 'template',
          template: { name: r.template.name, language: { code: r.template.language } },
        }
      : {
          messaging_product: 'whatsapp',
          to: r.replyTo,
          type: 'text',
          text: { body: r.text, preview_url: false },
        };
    const res = await graph<{ messages: { id: string }[] }>(
      'whatsapp',
      ctx,
      `/${auth.externalAccountId}/messages`,
      auth.accessToken,
      { json: body },
    );
    return { externalId: res.data.messages[0]!.id };
  },
};

/** Turns a WhatsApp Cloud API webhook payload into inbox items (text and media captions). */
export function whatsappWebhookItems(payload: unknown): { phoneNumberId: string; item: InboxItem }[] {
  const out: { phoneNumberId: string; item: InboxItem }[] = [];
  const p = payload as {
    entry?: {
      changes?: {
        field?: string;
        value?: {
          metadata?: { phone_number_id?: string };
          contacts?: { wa_id: string; profile?: { name?: string } }[];
          messages?: {
            id: string;
            from: string;
            timestamp: string;
            type: string;
            text?: { body?: string };
            image?: { caption?: string };
            button?: { text?: string };
          }[];
        };
      }[];
    }[];
  };
  for (const e of p.entry ?? [])
    for (const c of e.changes ?? []) {
      if (c.field !== 'messages') continue;
      const v = c.value ?? {};
      const phone = v.metadata?.phone_number_id;
      if (!phone) continue;
      for (const m of v.messages ?? []) {
        const name = v.contacts?.find((x) => x.wa_id === m.from)?.profile?.name ?? `+${m.from}`;
        const text = m.text?.body ?? m.image?.caption ?? m.button?.text ?? `[${m.type}]`;
        out.push({
          phoneNumberId: phone,
          item: {
            kind: 'whatsapp',
            threadId: m.from,
            externalId: m.id,
            authorName: name,
            authorId: m.from,
            text,
            sentAt: new Date(Number(m.timestamp) * 1000),
            fromBusiness: false,
          },
        });
      }
    }
  return out;
}

// ── LinkedIn organization pages ──────────────────────────────────────────────────────────────────────────────────

function li<T>(ctx: ConnectorContext, path: string, token: string, opts: CallOptions = {}) {
  return call<T>('linkedin', ctx, `https://api.linkedin.com/rest${path}`, {
    ...opts,
    headers: {
      authorization: `Bearer ${token}`,
      'Linkedin-Version': LINKEDIN_VERSION,
      'X-Restli-Protocol-Version': '2.0.0',
      ...opts.headers,
    },
  });
}
interface LiComment {
  id?: string;
  $URN?: string;
  commentUrn?: string;
  actor: string;
  message?: { text?: string };
  created?: { time: number };
  parentComment?: string;
}

const linkedin: EngageAdapter = {
  async insights(auth, ctx, q) {
    const org = encodeURIComponent(auth.externalAccountId);
    const out: MetricSample[] = [];
    if (q.posts.length) {
      const shares = q.posts
        .slice(0, 20)
        .map((u) => encodeURIComponent(u))
        .join(',');
      const r = await li<{
        elements?: { share?: string; ugcPost?: string; totalShareStatistics?: Record<string, number> }[];
      }>(
        ctx,
        `/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${org}&shares=List(${shares})`,
        auth.accessToken,
      );
      for (const e of r.data.elements ?? []) {
        const s = e.totalShareStatistics ?? {};
        const id = e.share ?? e.ugcPost ?? '';
        out.push(
          { time: q.until, externalPostId: id, name: 'views', value: num(s.impressionCount) },
          { time: q.until, externalPostId: id, name: 'clicks', value: num(s.clickCount) },
          {
            time: q.until,
            externalPostId: id,
            name: 'engagements',
            value: num(s.likeCount) + num(s.commentCount) + num(s.shareCount),
          },
        );
      }
    }
    return out;
  },
  async inbox(auth, ctx, q) {
    const out: InboxItem[] = [];
    for (const urn of q.posts.slice(0, 20)) {
      const r = await li<{ elements?: LiComment[] }>(
        ctx,
        `/socialActions/${encodeURIComponent(urn)}/comments?count=50`,
        auth.accessToken,
      );
      for (const c of r.data.elements ?? []) {
        const id = c.commentUrn ?? c.$URN ?? c.id ?? '';
        const sentAt = new Date(c.created?.time ?? 0);
        if (!id || sentAt < q.since) continue;
        out.push({
          kind: 'comment',
          threadId: c.parentComment ?? id,
          objectId: urn,
          externalId: id,
          authorName: c.actor === auth.externalAccountId ? 'Page' : 'LinkedIn member',
          authorId: c.actor,
          text: c.message?.text ?? '',
          sentAt,
          fromBusiness: c.actor === auth.externalAccountId,
        });
      }
    }
    return out;
  },
  async reply(auth, ctx, r) {
    const parent = r.replyTo;
    const object = r.threadId.startsWith('urn:li:comment:') ? parent : r.threadId;
    const res = await li<{ id?: string; commentUrn?: string }>(
      ctx,
      `/socialActions/${encodeURIComponent(object)}/comments`,
      auth.accessToken,
      {
        json: {
          actor: auth.externalAccountId,
          object,
          message: { text: r.text },
          ...(parent !== object ? { parentComment: parent } : {}),
        },
      },
    );
    return { externalId: res.data.commentUrn ?? res.data.id ?? `${Date.now()}` };
  },
};

// ── YouTube ──────────────────────────────────────────────────────────────────────────────────────────────────────

const yt = <T>(ctx: ConnectorContext, url: string, token: string, opts: CallOptions = {}) =>
  call<T>('youtube', ctx, url, { ...opts, headers: { authorization: `Bearer ${token}`, ...opts.headers } });

interface YtThread {
  id: string;
  snippet: {
    videoId?: string;
    topLevelComment: {
      id: string;
      snippet: {
        textOriginal?: string;
        authorDisplayName?: string;
        authorChannelId?: { value: string };
        publishedAt: string;
      };
    };
  };
}

const youtube: EngageAdapter = {
  async insights(auth, ctx, q) {
    const qs = new URLSearchParams({
      ids: 'channel==MINE',
      startDate: q.since.toISOString().slice(0, 10),
      endDate: q.until.toISOString().slice(0, 10),
      metrics: 'views,likes,comments,shares,subscribersGained',
      dimensions: 'day',
    });
    const r = await yt<{ rows?: (string | number)[][] }>(
      ctx,
      `https://youtubeanalytics.googleapis.com/v2/reports?${qs}`,
      auth.accessToken,
    );
    const out: MetricSample[] = [];
    for (const row of r.data.rows ?? []) {
      const [d, views, likes, comments, shares, subs] = row as [
        string,
        number,
        number,
        number,
        number,
        number,
      ];
      const time = day(d);
      out.push(
        { time, name: 'views', value: num(views) },
        { time, name: 'engagements', value: num(likes) + num(comments) + num(shares) },
        { time, name: 'followers', value: num(subs) },
      );
    }
    return out;
  },
  async inbox(auth, ctx, q) {
    const r = await yt<{ items?: YtThread[] }>(
      ctx,
      `https://www.googleapis.com/youtube/v3/commentThreads?part=snippet&allThreadsRelatedToChannelId=${encodeURIComponent(auth.externalAccountId)}&maxResults=50&order=time`,
      auth.accessToken,
    );
    return (r.data.items ?? [])
      .map((t) => {
        const s = t.snippet.topLevelComment.snippet;
        return {
          kind: 'comment' as const,
          threadId: t.id,
          ...(t.snippet.videoId ? { objectId: t.snippet.videoId } : {}),
          externalId: t.snippet.topLevelComment.id,
          authorName: s.authorDisplayName ?? 'YouTube viewer',
          ...(s.authorChannelId?.value ? { authorId: s.authorChannelId.value } : {}),
          text: s.textOriginal ?? '',
          sentAt: new Date(s.publishedAt),
          fromBusiness: s.authorChannelId?.value === auth.externalAccountId,
        };
      })
      .filter((i) => i.sentAt >= q.since);
  },
  async reply(auth, ctx, r) {
    const res = await yt<{ id: string }>(
      ctx,
      'https://www.googleapis.com/youtube/v3/comments?part=snippet',
      auth.accessToken,
      {
        json: { snippet: { parentId: r.threadId, textOriginal: r.text } },
      },
    );
    return { externalId: res.data.id };
  },
};

// ── X (paid reads: off unless the workspace turns it on) ─────────────────────────────────────────────────────────

const xc = <T>(ctx: ConnectorContext, path: string, token: string, opts: CallOptions = {}) =>
  call<T>('x', ctx, `https://api.x.com/2${path}`, {
    ...opts,
    headers: { authorization: `Bearer ${token}`, ...opts.headers },
  });

const x: EngageAdapter = {
  async insights(auth, ctx, q) {
    if (!q.posts.length) return [];
    const r = await xc<{ data?: { id: string; public_metrics?: Record<string, number> }[] }>(
      ctx,
      `/tweets?ids=${q.posts.slice(0, 100).join(',')}&tweet.fields=public_metrics`,
      auth.accessToken,
    );
    return (r.data.data ?? []).flatMap((t) => {
      const m = t.public_metrics ?? {};
      return [
        { time: q.until, externalPostId: t.id, name: 'views' as const, value: num(m.impression_count) },
        {
          time: q.until,
          externalPostId: t.id,
          name: 'engagements' as const,
          value: num(m.like_count) + num(m.reply_count) + num(m.retweet_count) + num(m.quote_count),
        },
      ];
    });
  },
  async inbox(auth, ctx, q) {
    const r = await xc<{
      data?: { id: string; text: string; author_id: string; created_at: string; conversation_id?: string }[];
      includes?: { users?: { id: string; username: string; name: string }[] };
    }>(
      ctx,
      `/users/${auth.externalAccountId}/mentions?max_results=50&start_time=${q.since.toISOString()}&tweet.fields=created_at,author_id,conversation_id&expansions=author_id`,
      auth.accessToken,
    );
    const users = new Map((r.data.includes?.users ?? []).map((u) => [u.id, u]));
    return (r.data.data ?? []).map((t) => ({
      kind: 'mention' as const,
      threadId: t.conversation_id ?? t.id,
      externalId: t.id,
      authorName: users.get(t.author_id) ? `@${users.get(t.author_id)!.username}` : 'X user',
      authorId: t.author_id,
      text: t.text,
      sentAt: new Date(t.created_at),
      fromBusiness: t.author_id === auth.externalAccountId,
    }));
  },
  async reply(auth, ctx, r) {
    const res = await xc<{ data: { id: string } }>(ctx, '/tweets', auth.accessToken, {
      json: { text: r.text, reply: { in_reply_to_tweet_id: r.replyTo } },
    });
    return { externalId: res.data.data.id };
  },
};

export const ENGAGE: Partial<Record<PlatformId, EngageAdapter>> = {
  facebook,
  instagram,
  whatsapp,
  linkedin,
  youtube,
  x,
};

/** The adapter for a platform, or a clear error when the platform offers no such API (TikTok comments, F8). */
export function engageFor(platform: PlatformId, need: keyof EngageAdapter): EngageAdapter {
  const a = ENGAGE[platform];
  if (!a?.[need])
    throw new ConnectorError(platform, 'validation', `${platform} has no ${need} API we can use`, {
      platformCode: 'not_supported',
    });
  return a;
}
