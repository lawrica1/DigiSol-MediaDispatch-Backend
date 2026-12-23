import { assertPublishable, defaultAdapt, opt, probeHealth, sameText, validateWith } from '../base.js';
import { ConnectorError } from '../errors.js';
import { call, expiresAt, oauthUrl, readAll, type CallOptions } from '../http.js';
import { issue } from '../rules.js';
import { firstLine } from '../text.js';
import type {
  AdaptedPost,
  ChannelAuth,
  Connector,
  ConnectorContext,
  Issue,
  PendingRef,
  PublishResult,
} from '../types.js';

const P = 'pinterest' as const;
const API = 'https://api.pinterest.com/v5';
const SCOPES = ['boards:read', 'pins:read', 'pins:write', 'user_accounts:read'] as const;

function pin<T>(ctx: ConnectorContext, path: string, token: string, opts: CallOptions = {}) {
  return call<T>(P, ctx, `${API}${path}`, {
    ...opts,
    headers: { authorization: `Bearer ${token}`, ...opts.headers },
  });
}

function basic(ctx: ConnectorContext) {
  return `Basic ${Buffer.from(`${ctx.app.clientId}:${ctx.app.clientSecret}`).toString('base64')}`;
}

function validate(post: AdaptedPost): Issue[] {
  return validateWith(post, (p) =>
    opt<string>(p, 'boardId')
      ? []
      : [
          issue(
            'pinterest_board_required',
            'blocker',
            'options.boardId',
            'Choose the Pinterest board to pin to.',
            'Choisissez le tableau Pinterest.',
          ),
        ],
  );
}

async function createPin(
  ctx: ConnectorContext,
  auth: ChannelAuth,
  post: AdaptedPost,
  media_source: Record<string, unknown>,
): Promise<PublishResult> {
  const m = post.media[0];
  const r = await pin<{ id: string }>(ctx, '/pins', auth.accessToken, {
    json: {
      board_id: opt<string>(post, 'boardId'),
      title: post.title,
      description: post.body,
      ...(post.link ? { link: post.link } : {}),
      ...(m?.altText ? { alt_text: m.altText.slice(0, 500) } : {}),
      media_source,
    },
  });
  return { status: 'published', externalId: r.data.id, url: `https://www.pinterest.com/pin/${r.data.id}/` };
}

export const pinterest: Connector = {
  id: P,
  displayName: 'Pinterest',
  connectFlow: 'oauth',
  requiredScopes: SCOPES,
  capabilities: {
    formats: ['pin'],
    maxMedia: 1,
    altText: true,
    firstComment: false,
    auditGated: true,
    idempotentLookup: true,
  },

  authorizeUrl: (state, _challenge, app) =>
    oauthUrl('https://www.pinterest.com/oauth/', {
      client_id: app.clientId,
      redirect_uri: app.redirectUri,
      response_type: 'code',
      scope: SCOPES.join(','),
      state,
    }),

  async exchangeCode(code, _verifier, ctx) {
    const t = await call<{ access_token: string; refresh_token: string; expires_in: number; scope: string }>(
      P,
      ctx,
      `${API}/oauth/token`,
      {
        headers: { authorization: basic(ctx) },
        form: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: ctx.app.redirectUri,
        }),
      },
    );
    const me = await pin<{ username: string; profile_image?: string; id?: string }>(
      ctx,
      '/user_account',
      t.data.access_token,
    );
    return [
      {
        name: me.data.username,
        handle: `@${me.data.username}`,
        avatarUrl: me.data.profile_image,
        auth: {
          accessToken: t.data.access_token,
          refreshToken: t.data.refresh_token,
          expiresAt: expiresAt(t.data.expires_in, ctx.now?.() ?? new Date()),
          externalAccountId: me.data.id ?? me.data.username,
          scopes: t.data.scope.split(','),
        },
      },
    ];
  },

  async refresh(auth, ctx) {
    if (!auth.refreshToken) throw new ConnectorError(P, 'auth', 'no refresh token; reconnect');
    const t = await call<{ access_token: string; expires_in: number; refresh_token?: string }>(
      P,
      ctx,
      `${API}/oauth/token`,
      {
        headers: { authorization: basic(ctx) },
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

  async listTargets(auth, ctx) {
    const r = await pin<{ items: { id: string; name: string }[] }>(
      ctx,
      '/boards?page_size=100',
      auth.accessToken,
    );
    return r.data.items.map((b) => ({ id: b.id, name: b.name }));
  },

  adapt: (master, options) => {
    const p = defaultAdapt(P, master, options, () => 'pin');
    p.title ??= firstLine(master.body).slice(0, 100);
    return p;
  },

  validate,

  async publish(post, auth, ctx) {
    assertPublishable(post, validate(post));
    const m = post.media[0]!;
    if (m.kind === 'image') return createPin(ctx, auth, post, { source_type: 'image_url', url: m.url });
    const reg = await pin<{
      media_id: string;
      upload_url: string;
      upload_parameters: Record<string, string>;
    }>(ctx, '/media', auth.accessToken, {
      json: { media_type: 'video' },
    });
    const fd = new FormData();
    for (const [k, v] of Object.entries(reg.data.upload_parameters)) fd.set(k, v);
    fd.set('file', new Blob([(await readAll(ctx, m)) as Uint8Array<ArrayBuffer>], { type: m.mime }));
    await call(P, ctx, reg.data.upload_url, { method: 'POST', body: fd });
    return { status: 'processing', pending: { step: 'media', ref: reg.data.media_id }, retryInMs: 15_000 };
  },

  async resume(pending: PendingRef, auth, ctx, post) {
    const r = await pin<{ status: string }>(ctx, `/media/${pending.ref}`, auth.accessToken);
    if (r.data.status === 'succeeded') {
      return createPin(ctx, auth, post, {
        source_type: 'video_id',
        media_id: pending.ref,
        cover_image_key_frame_time: 0,
      });
    }
    if (r.data.status === 'failed')
      throw new ConnectorError(P, 'validation', 'Pinterest could not process the video');
    return { status: 'processing', pending, retryInMs: 15_000 };
  },

  async findExisting(post, auth, since, ctx) {
    const r = await pin<{ items: { id: string; description?: string; created_at: string }[] }>(
      ctx,
      `/boards/${opt<string>(post, 'boardId')}/pins?page_size=10`,
      auth.accessToken,
    );
    const hit = r.data.items.find(
      (p) => Date.parse(p.created_at) >= since.getTime() - 60_000 && sameText(p.description, post.body),
    );
    return hit ? { externalId: hit.id, url: `https://www.pinterest.com/pin/${hit.id}/` } : null;
  },

  health: (auth, ctx) => probeHealth(() => pin(ctx, '/user_account', auth.accessToken)),
};
