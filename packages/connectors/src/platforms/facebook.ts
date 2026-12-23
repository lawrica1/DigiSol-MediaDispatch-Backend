import { assertPublishable, defaultAdapt, probeHealth, sameText, validateWith } from '../base.js';
import { ConnectorError } from '../errors.js';
import { issue } from '../rules.js';
import type {
  AdaptedPost,
  Connector,
  ConnectorContext,
  ChannelAuth,
  PublishResult,
  PendingRef,
} from '../types.js';
import { facebookAuthorizeUrl, facebookUserToken, graph, listPages, unix } from './meta.js';

const P = 'facebook' as const;
const SCOPES = ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'publish_video'] as const;

const postUrl = (id: string) => `https://www.facebook.com/${id}`;

function extra(post: AdaptedPost) {
  return validateWith(post, (p) => {
    const out = [];
    if (p.format === 'reel' && (p.media.length !== 1 || p.media[0]!.kind !== 'video')) {
      out.push(
        issue(
          'reel_needs_one_video',
          'blocker',
          'media',
          'A Facebook Reel needs exactly one vertical video.',
          'Un Reel Facebook exige exactement une vidéo verticale.',
        ),
      );
    }
    if (p.media.length > 1 && p.media.some((m) => m.kind === 'video')) {
      out.push(
        issue(
          'fb_video_single',
          'blocker',
          'media',
          'Facebook posts take one video, or several photos.',
          'Facebook accepte une vidéo, ou plusieurs photos.',
        ),
      );
    }
    return out;
  });
}

export const facebook: Connector = {
  id: P,
  displayName: 'Facebook Page',
  connectFlow: 'oauth',
  requiredScopes: SCOPES,
  capabilities: {
    formats: ['text', 'link', 'image', 'carousel', 'video', 'reel'],
    maxMedia: 10,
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
      .filter((p) => !p.tasks || p.tasks.includes('CREATE_CONTENT'))
      .map((p) => ({
        name: p.name,
        avatarUrl: p.picture?.data?.url,
        auth: { accessToken: p.access_token, externalAccountId: p.id, scopes: [...SCOPES] },
      }));
  },

  adapt: (master, options) =>
    defaultAdapt(P, master, options, (m) => {
      const v = m.media.find((x) => x.kind === 'video');
      if (v && v.width && v.height && v.height > v.width && (v.durationMs ?? 0) <= 90_000) return 'reel';
      if (v) return 'video';
      if (m.media.length > 1) return 'carousel';
      if (m.media.length === 1) return 'image';
      return m.link ? 'link' : 'text';
    }),

  validate: extra,

  async publish(post, auth, ctx): Promise<PublishResult> {
    assertPublishable(post, extra(post));
    const page = auth.externalAccountId;
    const t = auth.accessToken;
    switch (post.format) {
      case 'image': {
        const m = post.media[0]!;
        const r = await graph<{ id: string; post_id: string }>(P, ctx, `/${page}/photos`, t, {
          json: { url: m.url, caption: post.body, alt_text_custom: m.altText, published: true },
        });
        return { status: 'published', externalId: r.data.post_id, url: postUrl(r.data.post_id) };
      }
      case 'carousel': {
        const ids: string[] = [];
        for (const m of post.media) {
          const r = await graph<{ id: string }>(P, ctx, `/${page}/photos`, t, {
            json: { url: m.url, published: false, alt_text_custom: m.altText },
          });
          ids.push(r.data.id);
        }
        const r = await graph<{ id: string }>(P, ctx, `/${page}/feed`, t, {
          json: { message: post.body, attached_media: ids.map((id) => ({ media_fbid: id })) },
        });
        return { status: 'published', externalId: r.data.id, url: postUrl(r.data.id) };
      }
      case 'video': {
        const m = post.media[0]!;
        const r = await graph<{ id: string }>(P, ctx, `/${page}/videos`, t, {
          json: { file_url: m.url, description: post.body, title: post.title },
        });
        return { status: 'processing', pending: { step: 'video', ref: r.data.id }, retryInMs: 30_000 };
      }
      case 'reel': {
        const m = post.media[0]!;
        const start = await graph<{ video_id: string }>(P, ctx, `/${page}/video_reels`, t, {
          json: { upload_phase: 'start' },
        });
        const id = start.data.video_id;
        await graph(P, ctx, `https://rupload.facebook.com/video-upload/v26.0/${id}`, t, {
          method: 'POST',
          headers: { authorization: `OAuth ${t}`, file_url: m.url },
        });
        await graph(P, ctx, `/${page}/video_reels`, t, {
          json: { upload_phase: 'finish', video_id: id, video_state: 'PUBLISHED', description: post.body },
        });
        return { status: 'processing', pending: { step: 'video', ref: id }, retryInMs: 30_000 };
      }
      default: {
        const r = await graph<{ id: string }>(P, ctx, `/${page}/feed`, t, {
          json: post.link ? { message: post.body, link: post.link } : { message: post.body },
        });
        return { status: 'published', externalId: r.data.id, url: postUrl(r.data.id) };
      }
    }
  },

  async resume(pending: PendingRef, auth: ChannelAuth, ctx: ConnectorContext): Promise<PublishResult> {
    const r = await graph<{
      status?: {
        video_status?: string;
        processing_phase?: { status?: string; error?: { message?: string } };
      };
      permalink_url?: string;
    }>(P, ctx, `/${pending.ref}?fields=status,permalink_url`, auth.accessToken);
    const s = r.data.status?.video_status;
    if (s === 'ready' || s === 'published') {
      const url = r.data.permalink_url
        ? `https://www.facebook.com${r.data.permalink_url}`
        : postUrl(pending.ref);
      return { status: 'published', externalId: pending.ref, url };
    }
    if (s === 'error') {
      throw new ConnectorError(
        P,
        'validation',
        r.data.status?.processing_phase?.error?.message ?? 'video processing failed',
      );
    }
    return { status: 'processing', pending, retryInMs: 30_000 };
  },

  async findExisting(post, auth, since, ctx) {
    const r = await graph<{ data: { id: string; message?: string; created_time: string }[] }>(
      P,
      ctx,
      `/${auth.externalAccountId}/published_posts?fields=id,message,created_time&since=${unix(since)}&limit=25`,
      auth.accessToken,
    );
    const hit = r.data.data.find((p) => sameText(p.message, post.body));
    return hit ? { externalId: hit.id, url: postUrl(hit.id) } : null;
  },

  health: (auth, ctx) =>
    probeHealth(() => graph(P, ctx, `/${auth.externalAccountId}?fields=id,name`, auth.accessToken)),
};
