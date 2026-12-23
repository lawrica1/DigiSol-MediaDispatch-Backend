import { assertPublishable, defaultAdapt, probeHealth, sameText, validateWith } from '../base.js';
import { ConnectorError } from '../errors.js';
import { call, expiresAt, oauthUrl, readAll, type CallOptions } from '../http.js';
import { issue } from '../rules.js';
import type {
  AdaptedPost,
  ChannelAuth,
  Connector,
  ConnectedAccount,
  ConnectorContext,
  MediaItem,
  PendingRef,
  PublishResult,
} from '../types.js';

const P = 'linkedin' as const;
export const LINKEDIN_VERSION = '202605';
const API = 'https://api.linkedin.com/rest';
const SCOPES = [
  'openid',
  'profile',
  'w_member_social',
  'w_organization_social',
  'r_organization_social',
  'rw_organization_admin',
] as const;
const PART = 4 * 1024 * 1024;

function li<T>(ctx: ConnectorContext, path: string, token: string, opts: CallOptions = {}) {
  return call<T>(P, ctx, path.startsWith('http') ? path : `${API}${path}`, {
    ...opts,
    headers: {
      authorization: `Bearer ${token}`,
      'Linkedin-Version': LINKEDIN_VERSION,
      'X-Restli-Protocol-Version': '2.0.0',
      ...opts.headers,
    },
    classify: (s, b) => {
      const code = (b as { code?: string })?.code;
      if (s === 422 || code === 'DUPLICATE_POST')
        return { kind: 'validation', code: code ?? 'unprocessable' };
      if (s === 426) return { kind: 'platform', code: 'version' };
      return undefined;
    },
  });
}

/**
 * LinkedIn "little text": reserved characters must be escaped, and hashtags are written as
 * {hashtag|\#|tag} so they become real hashtags instead of literal text.
 */
export function littleText(s: string): string {
  const tags: string[] = [];
  const marked = s
    .replaceAll('\u0000', '')
    .replace(/(^|[^\p{L}\p{N}_])#([\p{L}\p{N}_]+)/gu, (_m, pre: string, tag: string) => {
      tags.push(tag);
      return `${pre}\u0000${tags.length - 1}\u0000`;
    });
  const escaped = marked.replace(/[\\|{}@[\]()<>#*_~]/g, (c) => `\\${c}`);
  // eslint-disable-next-line no-control-regex -- NUL is the placeholder inserted above; it never occurs in user text (stripped first).
  return escaped.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => `{hashtag|\\#|${tags[Number(i)]!}}`);
}

async function uploadImage(ctx: ConnectorContext, auth: ChannelAuth, m: MediaItem) {
  const init = await li<{ value: { uploadUrl: string; image: string } }>(
    ctx,
    '/images?action=initializeUpload',
    auth.accessToken,
    {
      json: { initializeUploadRequest: { owner: auth.externalAccountId } },
    },
  );
  await call(P, ctx, init.data.value.uploadUrl, {
    method: 'PUT',
    headers: { authorization: `Bearer ${auth.accessToken}`, 'content-type': 'application/octet-stream' },
    body: await readAll(ctx, m),
  });
  return init.data.value.image;
}

async function uploadVideo(ctx: ConnectorContext, auth: ChannelAuth, m: MediaItem) {
  const init = await li<{
    value: {
      video: string;
      uploadToken: string;
      uploadInstructions: { uploadUrl: string; firstByte: number; lastByte: number }[];
    };
  }>(ctx, '/videos?action=initializeUpload', auth.accessToken, {
    json: {
      initializeUploadRequest: {
        owner: auth.externalAccountId,
        fileSizeBytes: m.bytes,
        uploadCaptions: false,
        uploadThumbnail: false,
      },
    },
  });
  const { video, uploadToken, uploadInstructions } = init.data.value;
  const etags: string[] = [];
  let i = 0;
  for await (const chunk of ctx.media.chunks(m, PART)) {
    const ins = uploadInstructions[i++];
    if (!ins) throw new ConnectorError(P, 'validation', 'more parts than upload instructions');
    const r = await call(P, ctx, ins.uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: chunk,
    });
    etags.push(r.headers.get('etag') ?? '');
  }
  await li(ctx, '/videos?action=finalizeUpload', auth.accessToken, {
    json: { finalizeUploadRequest: { video, uploadToken, uploadedPartIds: etags } },
  });
  return video;
}

function content(post: AdaptedPost, ids: string[]) {
  if (ids.length > 1)
    return { multiImage: { images: ids.map((id, i) => ({ id, altText: post.media[i]?.altText ?? '' })) } };
  if (ids.length === 1)
    return {
      media: {
        id: ids[0],
        ...(post.media[0]?.altText ? { altText: post.media[0].altText } : {}),
        ...(post.title ? { title: post.title } : {}),
      },
    };
  if (post.link) return { article: { source: post.link, ...(post.title ? { title: post.title } : {}) } };
  return undefined;
}

async function createPost(
  ctx: ConnectorContext,
  auth: ChannelAuth,
  post: AdaptedPost,
  ids: string[],
): Promise<PublishResult> {
  const c = content(post, ids);
  const r = await li(ctx, '/posts', auth.accessToken, {
    json: {
      author: auth.externalAccountId,
      commentary: littleText(post.body),
      visibility: 'PUBLIC',
      distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
      ...(c ? { content: c } : {}),
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: false,
    },
  });
  const urn = r.headers.get('x-restli-id');
  if (!urn) throw new ConnectorError(P, 'platform', 'post created without an id header', { ambiguous: true });
  return { status: 'published', externalId: urn, url: `https://www.linkedin.com/feed/update/${urn}` };
}

function validate(post: AdaptedPost) {
  return validateWith(post, (p) =>
    p.media.filter((m) => m.kind === 'video').length > 1
      ? [
          issue(
            'li_one_video',
            'blocker',
            'media',
            'LinkedIn posts take one video.',
            'LinkedIn accepte une seule vidéo par post.',
          ),
        ]
      : [],
  );
}

export const linkedin: Connector = {
  id: P,
  displayName: 'LinkedIn (profile or Company Page)',
  connectFlow: 'oauth',
  // Publishing needs only the write scopes; the read/admin scopes are used while connecting (organisation list).
  requiredScopes: ['w_member_social', 'w_organization_social'],
  capabilities: {
    formats: ['text', 'link', 'image', 'carousel', 'video'],
    maxMedia: 20,
    altText: true,
    firstComment: false,
    auditGated: true,
    idempotentLookup: true,
  },

  authorizeUrl: (state, challenge, app) =>
    oauthUrl('https://www.linkedin.com/oauth/v2/authorization', {
      response_type: 'code',
      client_id: app.clientId,
      redirect_uri: app.redirectUri,
      state,
      scope: SCOPES.join(' '),
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }),

  async exchangeCode(code, verifier, ctx) {
    const t = await call<{
      access_token: string;
      expires_in: number;
      refresh_token?: string;
      scope?: string;
    }>(P, ctx, 'https://www.linkedin.com/oauth/v2/accessToken', {
      form: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: ctx.app.redirectUri,
        client_id: ctx.app.clientId,
        client_secret: ctx.app.clientSecret,
        code_verifier: verifier,
      }),
    });
    const token = t.data.access_token;
    const exp = expiresAt(t.data.expires_in, ctx.now?.() ?? new Date());
    const base = {
      accessToken: token,
      refreshToken: t.data.refresh_token,
      expiresAt: exp,
      scopes: t.data.scope?.split(/[ ,]/) ?? [...SCOPES],
    };
    const me = await call<{ sub: string; name: string; picture?: string }>(
      P,
      ctx,
      'https://api.linkedin.com/v2/userinfo',
      {
        headers: { authorization: `Bearer ${token}` },
      },
    );
    const out: ConnectedAccount[] = [
      {
        name: me.data.name,
        avatarUrl: me.data.picture,
        auth: { ...base, externalAccountId: `urn:li:person:${me.data.sub}` },
      },
    ];
    const acls = await li<{ elements: { organization: string; state: string }[] }>(
      ctx,
      '/organizationAcls?q=roleAssignee&role=ADMINISTRATOR&state=APPROVED',
      token,
    );
    for (const a of acls.data.elements) {
      const id = a.organization.split(':').pop()!;
      const org = await li<{ localizedName: string; vanityName?: string }>(
        ctx,
        `/organizations/${id}`,
        token,
      );
      out.push({
        name: org.data.localizedName,
        handle: org.data.vanityName,
        auth: { ...base, externalAccountId: a.organization },
      });
    }
    return out;
  },

  async refresh(auth, ctx) {
    if (!auth.refreshToken)
      throw new ConnectorError(P, 'auth', 'LinkedIn tokens last 60 days; reconnect to renew');
    const t = await call<{ access_token: string; expires_in: number; refresh_token?: string }>(
      P,
      ctx,
      'https://www.linkedin.com/oauth/v2/accessToken',
      {
        form: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: auth.refreshToken,
          client_id: ctx.app.clientId,
          client_secret: ctx.app.clientSecret,
        }),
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
    const v = post.media.find((m) => m.kind === 'video');
    if (v) {
      const urn = await uploadVideo(ctx, auth, v);
      return { status: 'processing', pending: { step: 'video', ref: urn }, retryInMs: 15_000 };
    }
    const ids: string[] = [];
    for (const m of post.media) ids.push(await uploadImage(ctx, auth, m));
    return createPost(ctx, auth, post, ids);
  },

  async resume(pending: PendingRef, auth, ctx, post) {
    const r = await li<{ status: string }>(
      ctx,
      `/videos/${encodeURIComponent(pending.ref)}`,
      auth.accessToken,
    );
    if (r.data.status === 'AVAILABLE') return createPost(ctx, auth, post, [pending.ref]);
    if (r.data.status === 'PROCESSING_FAILED')
      throw new ConnectorError(P, 'validation', 'LinkedIn could not process the video');
    return { status: 'processing', pending, retryInMs: 15_000 };
  },

  async findExisting(post, auth, since, ctx) {
    const r = await li<{ elements: { id: string; commentary?: string; createdAt: number }[] }>(
      ctx,
      `/posts?q=author&author=${encodeURIComponent(auth.externalAccountId)}&count=10&sortBy=CREATED`,
      auth.accessToken,
      { headers: { 'X-RestLi-Method': 'FINDER' } },
    );
    const want = littleText(post.body);
    const hit = r.data.elements.find(
      (e) => e.createdAt >= since.getTime() - 60_000 && sameText(e.commentary, want),
    );
    return hit ? { externalId: hit.id, url: `https://www.linkedin.com/feed/update/${hit.id}` } : null;
  },

  health: (auth, ctx) =>
    probeHealth(() =>
      call(P, ctx, 'https://api.linkedin.com/v2/userinfo', {
        headers: { authorization: `Bearer ${auth.accessToken}` },
      }),
    ),
};
