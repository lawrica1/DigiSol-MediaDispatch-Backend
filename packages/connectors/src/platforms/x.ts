import { assertPublishable, defaultAdapt, probeHealth, validateWith } from '../base.js';
import { ConnectorError, type ErrorKind } from '../errors.js';
import { call, expiresAt, oauthUrl, type CallOptions } from '../http.js';
import { LIMITS } from '../limits.js';
import { issue } from '../rules.js';
import { urls } from '../text.js';
import type {
  AdaptedPost,
  ChannelAuth,
  Connector,
  ConnectorContext,
  MediaItem,
  PendingRef,
  PublishResult,
} from '../types.js';

const P = 'x' as const;
const API = 'https://api.x.com/2';
const SCOPES = ['tweet.read', 'tweet.write', 'users.read', 'media.write', 'offline.access'] as const;
const CHUNK = 4 * 1024 * 1024;

function classify(status: number, body: unknown): { kind: ErrorKind; code?: string } | undefined {
  const b = body as { title?: string; type?: string; detail?: string };
  if (status === 403 && /duplicate/i.test(b?.detail ?? '')) return { kind: 'validation', code: 'duplicate' };
  if (status === 402 || /credits|usage cap|spend cap/i.test(b?.title ?? ''))
    return { kind: 'quota', code: 'payment' };
  return undefined;
}

function x<T>(ctx: ConnectorContext, path: string, token: string, opts: CallOptions = {}) {
  return call<T>(P, ctx, `${API}${path}`, {
    ...opts,
    headers: { authorization: `Bearer ${token}` },
    classify,
  });
}

function validate(post: AdaptedPost) {
  return validateWith(post, (p) => {
    const out = [];
    const gifs = p.media.filter((m) => m.mime === 'image/gif');
    if (
      (gifs.length && p.media.length > 1) ||
      (p.media.some((m) => m.kind === 'video') && p.media.length > 1)
    ) {
      out.push(
        issue(
          'x_media_combo',
          'blocker',
          'media',
          'X takes up to 4 photos, or 1 GIF, or 1 video.',
          'X accepte 4 photos, ou 1 GIF, ou 1 vidéo.',
        ),
      );
    }
    for (const g of gifs) {
      if (g.bytes > 15 * 1024 * 1024)
        out.push(
          issue(
            'x_gif_size',
            'blocker',
            'media',
            'Animated GIFs on X can be 15 MB at most.',
            'Les GIF animés sur X font 15 Mo au maximum.',
          ),
        );
    }
    const hasLink = urls(p.body).length > 0;
    out.push(
      issue(
        'x_cost',
        hasLink ? 'warning' : 'tip',
        'body',
        hasLink
          ? 'This X post has a link: X charges about $0.20 for it (about $0.015 without a link).'
          : 'X charges about $0.015 for this post.',
        hasLink
          ? 'Ce post X contient un lien : X facture environ 0,20 $ (environ 0,015 $ sans lien).'
          : 'X facture environ 0,015 $ pour ce post.',
        {
          params: { usd: hasLink ? 0.2 : 0.015 },
          source: LIMITS.x.sources[2],
          ...(hasLink ? { fix: 'remove_link' as const } : {}),
        },
      ),
    );
    return out;
  });
}

function category(m: MediaItem) {
  if (m.kind === 'video') return 'tweet_video';
  return m.mime === 'image/gif' ? 'tweet_gif' : 'tweet_image';
}

interface Processing {
  state: 'pending' | 'in_progress' | 'succeeded' | 'failed';
  check_after_secs?: number;
  error?: { message?: string };
}

async function upload(
  ctx: ConnectorContext,
  auth: ChannelAuth,
  m: MediaItem,
): Promise<{ id: string; processing?: Processing }> {
  const init = await x<{ data: { id: string } }>(ctx, '/media/upload/initialize', auth.accessToken, {
    json: { media_type: m.mime, total_bytes: m.bytes, media_category: category(m) },
  });
  const id = init.data.data.id;
  let segment = 0;
  for await (const chunk of ctx.media.chunks(m, CHUNK)) {
    const fd = new FormData();
    fd.set('segment_index', String(segment++));
    fd.set('media', new Blob([chunk as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }));
    await x(ctx, `/media/upload/${id}/append`, auth.accessToken, { method: 'POST', body: fd });
  }
  const fin = await x<{ data: { id: string; processing_info?: Processing } }>(
    ctx,
    `/media/upload/${id}/finalize`,
    auth.accessToken,
    { method: 'POST' },
  );
  if (m.altText) {
    await x(ctx, '/media/metadata', auth.accessToken, {
      json: { id, metadata: { alt_text: { text: m.altText.slice(0, 1000) } } },
    });
  }
  return { id, ...(fin.data.data.processing_info ? { processing: fin.data.data.processing_info } : {}) };
}

async function createPost(
  ctx: ConnectorContext,
  auth: ChannelAuth,
  text: string,
  mediaIds: string[],
): Promise<PublishResult> {
  const r = await x<{ data: { id: string } }>(ctx, '/tweets', auth.accessToken, {
    json: mediaIds.length ? { text, media: { media_ids: mediaIds } } : { text },
  });
  const id = r.data.data.id;
  return { status: 'published', externalId: id, url: `https://x.com/i/web/status/${id}` };
}

export const xConnector: Connector = {
  id: P,
  displayName: 'X',
  connectFlow: 'oauth',
  requiredScopes: SCOPES,
  // No free "did my post go out?" lookup on pay-per-use: ambiguous failures are held for a person to check.
  capabilities: {
    formats: ['text', 'image', 'carousel', 'video'],
    maxMedia: 4,
    altText: true,
    firstComment: false,
    auditGated: false,
    idempotentLookup: false,
  },

  authorizeUrl: (state, challenge, app) =>
    oauthUrl('https://x.com/i/oauth2/authorize', {
      response_type: 'code',
      client_id: app.clientId,
      redirect_uri: app.redirectUri,
      scope: SCOPES.join(' '),
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }),

  async exchangeCode(code, verifier, ctx) {
    const basic = Buffer.from(`${ctx.app.clientId}:${ctx.app.clientSecret}`).toString('base64');
    const t = await call<{ access_token: string; refresh_token?: string; expires_in: number; scope: string }>(
      P,
      ctx,
      `${API}/oauth2/token`,
      {
        headers: { authorization: `Basic ${basic}` },
        form: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: ctx.app.redirectUri,
          code_verifier: verifier,
        }),
      },
    );
    const me = await x<{ data: { id: string; name: string; username: string; profile_image_url?: string } }>(
      ctx,
      '/users/me?user.fields=profile_image_url',
      t.data.access_token,
    );
    return [
      {
        name: me.data.data.name,
        handle: `@${me.data.data.username}`,
        avatarUrl: me.data.data.profile_image_url,
        auth: {
          accessToken: t.data.access_token,
          refreshToken: t.data.refresh_token,
          expiresAt: expiresAt(t.data.expires_in, ctx.now?.() ?? new Date()),
          externalAccountId: me.data.data.id,
          scopes: t.data.scope.split(' '),
        },
      },
    ];
  },

  async refresh(auth, ctx) {
    if (!auth.refreshToken) throw new ConnectorError(P, 'auth', 'no refresh token; reconnect');
    const basic = Buffer.from(`${ctx.app.clientId}:${ctx.app.clientSecret}`).toString('base64');
    const t = await call<{ access_token: string; refresh_token?: string; expires_in: number }>(
      P,
      ctx,
      `${API}/oauth2/token`,
      {
        headers: { authorization: `Basic ${basic}` },
        form: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: auth.refreshToken }),
        classify: (s) => (s === 400 || s === 401 ? { kind: 'auth' } : undefined),
      },
    );
    return {
      ...auth,
      accessToken: t.data.access_token,
      refreshToken: t.data.refresh_token ?? auth.refreshToken,
      expiresAt: expiresAt(t.data.expires_in, ctx.now?.() ?? new Date()),
    };
  },

  adapt: (master, options) => defaultAdapt(P, master, options),
  validate,

  async publish(post, auth, ctx) {
    assertPublishable(post, validate(post));
    const ids: string[] = [];
    let waiting = false;
    for (const m of post.media) {
      const u = await upload(ctx, auth, m);
      ids.push(u.id);
      if (u.processing && u.processing.state !== 'succeeded') waiting = true;
    }
    if (waiting) {
      return {
        status: 'processing',
        pending: { step: 'media', ref: ids.join(','), data: {} },
        retryInMs: 10_000,
      };
    }
    return createPost(ctx, auth, post.body, ids);
  },

  async resume(pending: PendingRef, auth, ctx, post) {
    const ids = pending.ref.split(',');
    for (const id of ids) {
      const s = await x<{ data: { processing_info?: Processing } }>(
        ctx,
        `/media/upload?command=STATUS&media_id=${id}`,
        auth.accessToken,
      );
      const p = s.data.data.processing_info;
      if (p?.state === 'failed')
        throw new ConnectorError(
          P,
          'validation',
          `media processing failed: ${p.error?.message ?? ''}`.trim(),
        );
      if (p && p.state !== 'succeeded')
        return { status: 'processing', pending, retryInMs: (p.check_after_secs ?? 10) * 1000 };
    }
    return createPost(ctx, auth, post.body, ids);
  },

  health: (auth, ctx) => probeHealth(() => x(ctx, '/users/me', auth.accessToken)),
};
