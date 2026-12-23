import { assertPublishable, defaultAdapt, probeHealth, sameText, validateWith } from '../base.js';
import { ConnectorError } from '../errors.js';
import { call, expiresAt, oauthUrl, type CallOptions } from '../http.js';
import { issue } from '../rules.js';
import type {
  AdaptedPost,
  ChannelAuth,
  Connector,
  ConnectorContext,
  PendingRef,
  PublishResult,
} from '../types.js';
import { classifyMeta } from './meta.js';

const P = 'threads' as const;
const API = 'https://graph.threads.net/v1.0';
const SCOPES = ['threads_basic', 'threads_content_publish'] as const;

function th<T>(ctx: ConnectorContext, path: string, token: string, opts: CallOptions = {}) {
  return call<T>(P, ctx, path.startsWith('http') ? path : `${API}${path}`, {
    ...opts,
    headers: { authorization: `Bearer ${token}` },
    classify: classifyMeta,
  });
}

function validate(post: AdaptedPost) {
  return validateWith(post, (p) =>
    p.format === 'carousel' && p.media.length < 2
      ? [
          issue(
            'carousel_min',
            'blocker',
            'media',
            'A Threads carousel needs 2 to 20 items.',
            'Un carrousel Threads exige 2 à 20 éléments.',
          ),
        ]
      : [],
  );
}

async function publishContainer(
  ctx: ConnectorContext,
  auth: ChannelAuth,
  id: string,
): Promise<PublishResult> {
  const r = await th<{ id: string }>(ctx, `/${auth.externalAccountId}/threads_publish`, auth.accessToken, {
    json: { creation_id: id },
  });
  const l = await th<{ permalink?: string }>(ctx, `/${r.data.id}?fields=permalink`, auth.accessToken);
  return {
    status: 'published',
    externalId: r.data.id,
    ...(l.data.permalink ? { url: l.data.permalink } : {}),
  };
}

export const threads: Connector = {
  id: P,
  displayName: 'Threads',
  connectFlow: 'oauth',
  requiredScopes: SCOPES,
  capabilities: {
    formats: ['text', 'image', 'video', 'carousel'],
    maxMedia: 20,
    altText: true,
    firstComment: false,
    auditGated: false,
    idempotentLookup: true,
  },

  authorizeUrl: (state, _challenge, app) =>
    oauthUrl('https://threads.net/oauth/authorize', {
      client_id: app.clientId,
      redirect_uri: app.redirectUri,
      scope: SCOPES.join(','),
      response_type: 'code',
      state,
    }),

  async exchangeCode(code, _verifier, ctx) {
    const short = await call<{ access_token: string; user_id: string }>(
      P,
      ctx,
      'https://graph.threads.net/oauth/access_token',
      {
        form: new URLSearchParams({
          client_id: ctx.app.clientId,
          client_secret: ctx.app.clientSecret,
          grant_type: 'authorization_code',
          redirect_uri: ctx.app.redirectUri,
          code,
        }),
        classify: classifyMeta,
      },
    );
    const q = new URLSearchParams({
      grant_type: 'th_exchange_token',
      client_secret: ctx.app.clientSecret,
      access_token: short.data.access_token,
    });
    const long = await call<{ access_token: string; expires_in: number }>(
      P,
      ctx,
      `https://graph.threads.net/access_token?${q}`,
      { classify: classifyMeta },
    );
    const me = await th<{ id: string; username: string; threads_profile_picture_url?: string }>(
      ctx,
      '/me?fields=id,username,threads_profile_picture_url',
      long.data.access_token,
    );
    const now = ctx.now?.() ?? new Date();
    return [
      {
        name: me.data.username,
        handle: `@${me.data.username}`,
        avatarUrl: me.data.threads_profile_picture_url,
        auth: {
          accessToken: long.data.access_token,
          expiresAt: expiresAt(long.data.expires_in, now),
          externalAccountId: me.data.id,
          scopes: [...SCOPES],
        },
      },
    ];
  },

  async refresh(auth, ctx) {
    const q = new URLSearchParams({ grant_type: 'th_refresh_token', access_token: auth.accessToken });
    const r = await call<{ access_token: string; expires_in: number }>(
      P,
      ctx,
      `https://graph.threads.net/refresh_access_token?${q}`,
      { classify: classifyMeta },
    );
    return {
      ...auth,
      accessToken: r.data.access_token,
      expiresAt: expiresAt(r.data.expires_in, ctx.now?.() ?? new Date()),
    };
  },

  adapt: (master, options) => defaultAdapt(P, master, options),
  validate,

  async publish(post, auth, ctx) {
    assertPublishable(post, validate(post));
    const user = auth.externalAccountId;
    const mk = (body: Record<string, unknown>) =>
      th<{ id: string }>(ctx, `/${user}/threads`, auth.accessToken, { json: body }).then((r) => r.data.id);
    const media = (m: AdaptedPost['media'][number], carousel: boolean) => ({
      media_type: m.kind === 'video' ? 'VIDEO' : 'IMAGE',
      ...(m.kind === 'video' ? { video_url: m.url } : { image_url: m.url }),
      ...(m.altText ? { alt_text: m.altText } : {}),
      ...(carousel ? { is_carousel_item: true } : {}),
    });
    let id: string;
    if (post.format === 'carousel') {
      const children: string[] = [];
      for (const m of post.media) children.push(await mk(media(m, true)));
      id = await mk({ media_type: 'CAROUSEL', children: children.join(','), text: post.body });
    } else if (post.media[0]) {
      id = await mk({ ...media(post.media[0], false), text: post.body });
    } else {
      id = await mk({ media_type: 'TEXT', text: post.body });
    }
    if (post.media.some((m) => m.kind === 'video'))
      return { status: 'processing', pending: { step: 'container', ref: id }, retryInMs: 30_000 };
    return publishContainer(ctx, auth, id);
  },

  async resume(pending: PendingRef, auth, ctx) {
    const r = await th<{ status: string; error_message?: string }>(
      ctx,
      `/${pending.ref}?fields=status,error_message`,
      auth.accessToken,
    );
    if (r.data.status === 'FINISHED') return publishContainer(ctx, auth, pending.ref);
    if (r.data.status === 'ERROR' || r.data.status === 'EXPIRED') {
      throw new ConnectorError(
        P,
        'validation',
        `container ${r.data.status}: ${r.data.error_message ?? ''}`.trim(),
      );
    }
    return { status: 'processing', pending, retryInMs: 30_000 };
  },

  async findExisting(post, auth, since, ctx) {
    const r = await th<{ data: { id: string; text?: string; timestamp: string; permalink?: string }[] }>(
      ctx,
      `/${auth.externalAccountId}/threads?fields=id,text,timestamp,permalink&limit=10`,
      auth.accessToken,
    );
    const hit = r.data.data.find(
      (t) => Date.parse(t.timestamp) >= since.getTime() - 60_000 && sameText(t.text, post.body),
    );
    return hit ? { externalId: hit.id, ...(hit.permalink ? { url: hit.permalink } : {}) } : null;
  },

  health: (auth, ctx) => probeHealth(() => th(ctx, '/me?fields=id', auth.accessToken)),
};
