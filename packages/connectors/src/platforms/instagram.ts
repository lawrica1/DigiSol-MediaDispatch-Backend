import { assertPublishable, defaultAdapt, probeHealth, sameText, validateWith } from '../base.js';
import { ConnectorError } from '../errors.js';
import { LIMITS } from '../limits.js';
import { issue } from '../rules.js';
import type {
  AdaptedPost,
  ChannelAuth,
  Connector,
  ConnectorContext,
  MediaItem,
  PendingRef,
  PublishResult,
} from '../types.js';
import { facebookAuthorizeUrl, facebookUserToken, graph, listPages } from './meta.js';

const P = 'instagram' as const;
const SCOPES = [
  'instagram_basic',
  'instagram_content_publish',
  'pages_show_list',
  'pages_read_engagement',
  'business_management',
] as const;

function validate(post: AdaptedPost) {
  return validateWith(post, (p) => {
    const out = [];
    if (p.format === 'reel' && (p.media.length !== 1 || p.media[0]!.kind !== 'video')) {
      out.push(
        issue(
          'reel_needs_one_video',
          'blocker',
          'media',
          'An Instagram Reel needs exactly one video. Reels cannot be part of a carousel.',
          'Un Reel Instagram exige une seule vidéo. Les Reels ne peuvent pas être dans un carrousel.',
        ),
      );
    }
    if (p.format === 'carousel' && p.media.length < 2) {
      out.push(
        issue(
          'carousel_min',
          'blocker',
          'media',
          'An Instagram carousel needs at least 2 items.',
          'Un carrousel Instagram exige au moins 2 éléments.',
        ),
      );
    }
    return out;
  });
}

const VIDEO_WAIT = 20_000;

async function container(ctx: ConnectorContext, auth: ChannelAuth, body: Record<string, unknown>) {
  const r = await graph<{ id: string }>(P, ctx, `/${auth.externalAccountId}/media`, auth.accessToken, {
    json: body,
  });
  return r.data.id;
}

function item(m: MediaItem, carousel: boolean): Record<string, unknown> {
  const base: Record<string, unknown> = carousel ? { is_carousel_item: true } : {};
  if (m.kind === 'video') return { ...base, media_type: carousel ? 'VIDEO' : 'REELS', video_url: m.url };
  return { ...base, image_url: m.url, ...(m.altText ? { alt_text: m.altText } : {}) };
}

async function publishContainer(
  ctx: ConnectorContext,
  auth: ChannelAuth,
  creationId: string,
): Promise<PublishResult> {
  const r = await graph<{ id: string }>(
    P,
    ctx,
    `/${auth.externalAccountId}/media_publish`,
    auth.accessToken,
    {
      json: { creation_id: creationId },
    },
  );
  const id = r.data.id;
  const link = await graph<{ permalink?: string }>(P, ctx, `/${id}?fields=permalink`, auth.accessToken);
  return {
    status: 'published',
    externalId: id,
    ...(link.data.permalink ? { url: link.data.permalink } : {}),
  };
}

/** Instagram allows 100 API posts per rolling 24 h; we keep a margin (budget 50) and fail as quota, not error. */
async function assertQuota(ctx: ConnectorContext, auth: ChannelAuth) {
  const r = await graph<{ data: { quota_usage: number }[] }>(
    P,
    ctx,
    `/${auth.externalAccountId}/content_publishing_limit?fields=quota_usage,config`,
    auth.accessToken,
  );
  const used = r.data.data[0]?.quota_usage ?? 0;
  const budget = LIMITS.instagram.rates[0]!.budget!;
  if (used >= budget) {
    throw new ConnectorError(P, 'quota', `publishing budget used: ${used}/${budget} in the last 24 h`, {
      retryAfterMs: 60 * 60 * 1000,
    });
  }
}

export const instagram: Connector = {
  id: P,
  displayName: 'Instagram (Business or Creator)',
  connectFlow: 'oauth',
  requiredScopes: SCOPES,
  capabilities: {
    formats: ['image', 'carousel', 'reel'],
    maxMedia: 20,
    altText: true,
    firstComment: true,
    auditGated: false,
    idempotentLookup: true,
  },

  authorizeUrl: (state, challenge, app) => facebookAuthorizeUrl(SCOPES, state, challenge, app),

  async exchangeCode(code, verifier, ctx) {
    const user = await facebookUserToken(P, code, verifier, ctx);
    const pages = await listPages(P, ctx, user.access_token);
    return pages
      .filter((p) => p.instagram_business_account)
      .map((p) => {
        const ig = p.instagram_business_account!;
        return {
          name: ig.name ?? ig.username ?? p.name,
          handle: ig.username ? `@${ig.username}` : undefined,
          avatarUrl: ig.profile_picture_url,
          auth: {
            accessToken: p.access_token,
            externalAccountId: ig.id,
            scopes: [...SCOPES],
            extra: { pageId: p.id },
          },
        };
      });
  },

  adapt: (master, options) =>
    defaultAdapt(P, master, options, (m) =>
      m.media.length > 1 ? 'carousel' : m.media[0]?.kind === 'video' ? 'reel' : 'image',
    ),

  validate,

  async publish(post, auth, ctx) {
    assertPublishable(post, validate(post));
    await assertQuota(ctx, auth);
    if (post.format === 'carousel') {
      const children: string[] = [];
      for (const m of post.media) children.push(await container(ctx, auth, item(m, true)));
      const id = await container(ctx, auth, {
        media_type: 'CAROUSEL',
        children: children.join(','),
        caption: post.body,
      });
      if (post.media.some((m) => m.kind === 'video')) {
        return { status: 'processing', pending: { step: 'container', ref: id }, retryInMs: VIDEO_WAIT };
      }
      return publishContainer(ctx, auth, id);
    }
    const m = post.media[0]!;
    const id = await container(ctx, auth, {
      ...item(m, false),
      caption: post.body,
      ...(m.kind === 'video' ? { share_to_feed: true } : {}),
    });
    if (m.kind === 'video')
      return { status: 'processing', pending: { step: 'container', ref: id }, retryInMs: VIDEO_WAIT };
    return publishContainer(ctx, auth, id);
  },

  async resume(pending: PendingRef, auth: ChannelAuth, ctx: ConnectorContext) {
    const r = await graph<{ status_code: string; status?: string }>(
      P,
      ctx,
      `/${pending.ref}?fields=status_code,status`,
      auth.accessToken,
    );
    switch (r.data.status_code) {
      case 'FINISHED':
        return publishContainer(ctx, auth, pending.ref);
      case 'PUBLISHED':
        throw new ConnectorError(P, 'validation', 'container already published', { ambiguous: true });
      case 'ERROR':
      case 'EXPIRED':
        throw new ConnectorError(
          P,
          'validation',
          `media container ${r.data.status_code}: ${r.data.status ?? ''}`.trim(),
        );
      default:
        return { status: 'processing', pending, retryInMs: VIDEO_WAIT };
    }
  },

  async findExisting(post, auth, since, ctx) {
    const r = await graph<{
      data: { id: string; caption?: string; timestamp: string; permalink?: string }[];
    }>(
      P,
      ctx,
      `/${auth.externalAccountId}/media?fields=id,caption,timestamp,permalink&limit=10`,
      auth.accessToken,
    );
    const hit = r.data.data.find(
      (m) => Date.parse(m.timestamp) >= since.getTime() - 60_000 && sameText(m.caption, post.body),
    );
    return hit ? { externalId: hit.id, ...(hit.permalink ? { url: hit.permalink } : {}) } : null;
  },

  health: (auth, ctx) =>
    probeHealth(() => graph(P, ctx, `/${auth.externalAccountId}?fields=id,username`, auth.accessToken)),
};
