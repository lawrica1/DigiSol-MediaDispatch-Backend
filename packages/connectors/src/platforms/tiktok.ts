import { assertPublishable, defaultAdapt, opt, probeHealth, validateWith } from '../base.js';
import { ConnectorError, type ErrorKind } from '../errors.js';
import { call, expiresAt, oauthUrl, type CallOptions } from '../http.js';
import { issue } from '../rules.js';
import type {
  AdaptedPost,
  ChannelAuth,
  Connector,
  ConnectorContext,
  Issue,
  PendingRef,
  PublishResult,
} from '../types.js';

const P = 'tiktok' as const;
const API = 'https://open.tiktokapis.com/v2';
const SCOPES = ['user.info.basic', 'video.publish', 'video.upload'] as const;
export const TIKTOK_PRIVACY = [
  'PUBLIC_TO_EVERYONE',
  'MUTUAL_FOLLOW_FRIENDS',
  'FOLLOWER_OF_CREATOR',
  'SELF_ONLY',
] as const;

/** TikTok returns HTTP 200/4xx with {error:{code}}; codes from the Content Posting API reference. */
const CODES: Record<string, ErrorKind> = {
  access_token_invalid: 'auth',
  scope_not_authorized: 'permission',
  scope_permission_missed: 'permission',
  rate_limit_exceeded: 'rate_limit',
  spam_risk_too_many_posts: 'quota',
  spam_risk_user_banned_from_posting: 'policy',
  reached_active_user_cap: 'quota',
  unaudited_client_can_only_post_to_private_accounts: 'validation',
  privacy_level_option_mismatch: 'validation',
  url_ownership_unverified: 'validation',
  internal_error: 'platform',
};

function tt<T>(ctx: ConnectorContext, path: string, token: string, opts: CallOptions = {}) {
  return call<T & { error?: { code: string; message?: string } }>(P, ctx, `${API}${path}`, {
    ...opts,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=UTF-8' },
    classify: (_s, b) => {
      const code = (b as { error?: { code?: string } })?.error?.code;
      return code && CODES[code] ? { kind: CODES[code], code } : undefined;
    },
  }).then((r) => {
    const code = r.data.error?.code;
    if (code && code !== 'ok')
      throw new ConnectorError(P, CODES[code] ?? 'validation', `${code}: ${r.data.error?.message ?? ''}`, {
        platformCode: code,
      });
    return r;
  });
}

/** TikTok content-sharing guidelines: every choice is the creator's, made for each post, with no defaults. */
function validate(post: AdaptedPost): Issue[] {
  return validateWith(post, (p) => {
    const out: Issue[] = [];
    if (opt<string>(p, 'mode') === 'inbox') return out; // drafts go to the creator's inbox, who finishes in the app
    const privacy = opt<string>(p, 'privacyLevel');
    if (!privacy || !(TIKTOK_PRIVACY as readonly string[]).includes(privacy)) {
      out.push(
        issue(
          'tiktok_privacy_required',
          'blocker',
          'options.privacyLevel',
          'Choose who can view this TikTok video (TikTok requires the creator to choose every time).',
          'Choisissez qui peut voir cette vidéo TikTok (TikTok exige ce choix à chaque fois).',
        ),
      );
    }
    for (const k of ['allowComment', 'allowDuet', 'allowStitch'] as const) {
      if (typeof p.options[k] !== 'boolean') {
        out.push(
          issue(
            'tiktok_interaction_required',
            'blocker',
            `options.${k}`,
            'Confirm the comment, Duet and Stitch settings for this TikTok video.',
            'Confirmez les réglages Commentaires, Duo et Collage de cette vidéo TikTok.',
          ),
        );
        break;
      }
    }
    if (opt<boolean>(p, 'commercial')) {
      if (!opt<boolean>(p, 'brandOrganic') && !opt<boolean>(p, 'brandedContent')) {
        out.push(
          issue(
            'tiktok_commercial_type',
            'blocker',
            'options.commercial',
            'Say whether this promotes your own brand, a third party (branded content), or both.',
            'Indiquez si la vidéo promeut votre marque, un tiers (contenu de marque), ou les deux.',
          ),
        );
      }
      if (opt<boolean>(p, 'brandedContent') && privacy === 'SELF_ONLY') {
        out.push(
          issue(
            'tiktok_branded_private',
            'blocker',
            'options.privacyLevel',
            'Branded content cannot be private on TikTok.',
            'Le contenu de marque ne peut pas être privé sur TikTok.',
          ),
        );
      }
    }
    if (opt<boolean>(p, 'consent') !== true) {
      out.push(
        issue(
          'tiktok_consent',
          'blocker',
          'options.consent',
          'The creator must agree to TikTok’s Music Usage Confirmation before posting.',
          'Le créateur doit accepter la confirmation d’utilisation de la musique de TikTok.',
        ),
      );
    }
    return out;
  });
}

interface CreatorInfo {
  data: {
    privacy_level_options: string[];
    max_video_post_duration_sec: number;
    comment_disabled: boolean;
    duet_disabled: boolean;
    stitch_disabled: boolean;
    creator_username?: string;
  };
}

export const tiktok: Connector = {
  id: P,
  displayName: 'TikTok',
  connectFlow: 'oauth',
  requiredScopes: SCOPES,
  capabilities: {
    formats: ['video'],
    maxMedia: 1,
    altText: false,
    firstComment: false,
    auditGated: true,
    idempotentLookup: false,
  },

  authorizeUrl: (state, challenge, app) =>
    oauthUrl('https://www.tiktok.com/v2/auth/authorize/', {
      client_key: app.clientId,
      response_type: 'code',
      scope: SCOPES.join(','),
      redirect_uri: app.redirectUri,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }),

  async exchangeCode(code, verifier, ctx) {
    const t = await call<{
      access_token: string;
      refresh_token: string;
      expires_in: number;
      open_id: string;
      scope: string;
    }>(P, ctx, `${API}/oauth/token/`, {
      form: new URLSearchParams({
        client_key: ctx.app.clientId,
        client_secret: ctx.app.clientSecret,
        code,
        grant_type: 'authorization_code',
        redirect_uri: ctx.app.redirectUri,
        code_verifier: verifier,
      }),
    });
    const u = await tt<{
      data: { user: { open_id: string; display_name: string; username?: string; avatar_url?: string } };
    }>(ctx, '/user/info/?fields=open_id,display_name,username,avatar_url', t.data.access_token);
    const user = u.data.data.user;
    return [
      {
        name: user.display_name,
        handle: user.username ? `@${user.username}` : undefined,
        avatarUrl: user.avatar_url,
        auth: {
          accessToken: t.data.access_token,
          refreshToken: t.data.refresh_token,
          expiresAt: expiresAt(t.data.expires_in, ctx.now?.() ?? new Date()),
          externalAccountId: t.data.open_id,
          scopes: t.data.scope.split(','),
        },
      },
    ];
  },

  async refresh(auth, ctx) {
    if (!auth.refreshToken) throw new ConnectorError(P, 'auth', 'no refresh token; reconnect');
    const t = await call<{ access_token: string; refresh_token: string; expires_in: number }>(
      P,
      ctx,
      `${API}/oauth/token/`,
      {
        form: new URLSearchParams({
          client_key: ctx.app.clientId,
          client_secret: ctx.app.clientSecret,
          grant_type: 'refresh_token',
          refresh_token: auth.refreshToken,
        }),
        classify: (s) => (s >= 400 && s < 500 ? { kind: 'auth' } : undefined),
      },
    );
    return {
      ...auth,
      accessToken: t.data.access_token,
      refreshToken: t.data.refresh_token,
      expiresAt: expiresAt(t.data.expires_in, ctx.now?.() ?? new Date()),
    };
  },

  adapt: (master, options) => defaultAdapt(P, master, options, () => 'video'),
  validate,

  async publish(post, auth, ctx) {
    assertPublishable(post, validate(post));
    const video = post.media[0]!;
    const source_info = { source: 'PULL_FROM_URL', video_url: video.url };
    if (opt<string>(post, 'mode') === 'inbox') {
      const r = await tt<{ data: { publish_id: string } }>(
        ctx,
        '/post/publish/inbox/video/init/',
        auth.accessToken,
        { json: { source_info } },
      );
      return {
        status: 'processing',
        pending: { step: 'publish', ref: r.data.data.publish_id },
        retryInMs: 15_000,
      };
    }
    // Guideline: query creator info right before posting and honour what TikTok says this creator may do.
    const info = await tt<CreatorInfo>(ctx, '/post/publish/creator_info/query/', auth.accessToken, {
      method: 'POST',
    });
    const ci = info.data.data;
    const privacy = opt<string>(post, 'privacyLevel')!;
    if (!ci.privacy_level_options.includes(privacy)) {
      throw new ConnectorError(
        P,
        'validation',
        `privacy ${privacy} not offered to this creator (${ci.privacy_level_options.join(', ')})`,
        { platformCode: 'privacy_level_option_mismatch' },
      );
    }
    if (video.durationMs && video.durationMs / 1000 > ci.max_video_post_duration_sec) {
      throw new ConnectorError(
        P,
        'validation',
        `video longer than this creator's limit of ${ci.max_video_post_duration_sec}s`,
      );
    }
    const r = await tt<{ data: { publish_id: string } }>(ctx, '/post/publish/video/init/', auth.accessToken, {
      json: {
        post_info: {
          title: post.body,
          privacy_level: privacy,
          disable_comment: ci.comment_disabled || !opt<boolean>(post, 'allowComment'),
          disable_duet: ci.duet_disabled || !opt<boolean>(post, 'allowDuet'),
          disable_stitch: ci.stitch_disabled || !opt<boolean>(post, 'allowStitch'),
          brand_content_toggle: !!opt<boolean>(post, 'brandedContent'),
          brand_organic_toggle: !!opt<boolean>(post, 'brandOrganic'),
          is_aigc: !!opt<boolean>(post, 'aiGenerated'),
        },
        source_info,
      },
    });
    return {
      status: 'processing',
      pending: { step: 'publish', ref: r.data.data.publish_id },
      retryInMs: 15_000,
    };
  },

  async resume(pending: PendingRef, auth: ChannelAuth, ctx: ConnectorContext): Promise<PublishResult> {
    const r = await tt<{
      data: { status: string; fail_reason?: string; publicaly_available_post_id?: (string | number)[] };
    }>(ctx, '/post/publish/status/fetch/', auth.accessToken, { json: { publish_id: pending.ref } });
    const d = r.data.data;
    switch (d.status) {
      case 'PUBLISH_COMPLETE': {
        const id = d.publicaly_available_post_id?.[0];
        return id
          ? { status: 'published', externalId: String(id), url: `https://www.tiktok.com/video/${id}` }
          : { status: 'published', externalId: pending.ref, detail: { visibility: 'private' } };
      }
      case 'SEND_TO_USER_INBOX':
        return { status: 'published', externalId: pending.ref, detail: { inbox: true } };
      case 'FAILED':
        throw new ConnectorError(
          P,
          'validation',
          `TikTok rejected the video: ${d.fail_reason ?? 'unknown'}`,
          { platformCode: d.fail_reason },
        );
      default:
        return { status: 'processing', pending, retryInMs: 15_000 };
    }
  },

  health: (auth, ctx) => probeHealth(() => tt(ctx, '/user/info/?fields=open_id', auth.accessToken)),
};
