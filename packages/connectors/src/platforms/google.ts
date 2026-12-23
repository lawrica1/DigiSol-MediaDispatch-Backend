/** Google OAuth 2.0 (PKCE, offline access) shared by YouTube and Google Business Profile. */
import type { ErrorKind } from '../errors.js';
import { ConnectorError } from '../errors.js';
import { call, expiresAt, oauthUrl, type CallOptions } from '../http.js';
import type { ChannelAuth, ConnectorContext, PlatformApp, PlatformId } from '../types.js';

const REASONS: Record<string, ErrorKind> = {
  quotaExceeded: 'quota',
  uploadLimitExceeded: 'quota',
  dailyLimitExceeded: 'quota',
  rateLimitExceeded: 'rate_limit',
  userRateLimitExceeded: 'rate_limit',
  RATE_LIMIT_EXCEEDED: 'rate_limit',
  insufficientPermissions: 'permission',
  forbidden: 'permission',
  PERMISSION_DENIED: 'permission',
  authError: 'auth',
  UNAUTHENTICATED: 'auth',
  backendError: 'platform',
};

export function classifyGoogle(_s: number, body: unknown): { kind: ErrorKind; code?: string } | undefined {
  const e = (
    body as { error?: { status?: string; errors?: { reason?: string }[]; details?: { reason?: string }[] } }
  )?.error;
  const reason = e?.errors?.[0]?.reason ?? e?.details?.[0]?.reason ?? e?.status;
  return reason && REASONS[reason] ? { kind: REASONS[reason], code: reason } : undefined;
}

export function gcall<T>(
  platform: PlatformId,
  ctx: ConnectorContext,
  url: string,
  token: string,
  opts: CallOptions = {},
) {
  return call<T>(platform, ctx, url, {
    ...opts,
    headers: { authorization: `Bearer ${token}`, ...opts.headers },
    classify: classifyGoogle,
  });
}

export function googleAuthorizeUrl(
  scopes: readonly string[],
  state: string,
  challenge: string,
  app: PlatformApp,
) {
  return oauthUrl('https://accounts.google.com/o/oauth2/v2/auth', {
    client_id: app.clientId,
    redirect_uri: app.redirectUri,
    response_type: 'code',
    scope: scopes.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
}

export async function googleToken(
  platform: PlatformId,
  code: string,
  verifier: string,
  ctx: ConnectorContext,
) {
  const r = await call<{ access_token: string; refresh_token?: string; expires_in: number; scope: string }>(
    platform,
    ctx,
    'https://oauth2.googleapis.com/token',
    {
      form: new URLSearchParams({
        code,
        client_id: ctx.app.clientId,
        client_secret: ctx.app.clientSecret,
        redirect_uri: ctx.app.redirectUri,
        grant_type: 'authorization_code',
        code_verifier: verifier,
      }),
    },
  );
  return {
    accessToken: r.data.access_token,
    refreshToken: r.data.refresh_token,
    expiresAt: expiresAt(r.data.expires_in, ctx.now?.() ?? new Date()),
    scopes: r.data.scope.split(' '),
  };
}

export async function googleRefresh(
  platform: PlatformId,
  auth: ChannelAuth,
  ctx: ConnectorContext,
): Promise<ChannelAuth> {
  if (!auth.refreshToken) throw new ConnectorError(platform, 'auth', 'no refresh token; reconnect');
  const r = await call<{ access_token: string; expires_in: number }>(
    platform,
    ctx,
    'https://oauth2.googleapis.com/token',
    {
      form: new URLSearchParams({
        client_id: ctx.app.clientId,
        client_secret: ctx.app.clientSecret,
        refresh_token: auth.refreshToken,
        grant_type: 'refresh_token',
      }),
      // invalid_grant = revoked or expired refresh token: the user must reconnect.
      classify: (s) => (s === 400 || s === 401 ? { kind: 'auth', code: 'invalid_grant' } : undefined),
    },
  );
  return {
    ...auth,
    accessToken: r.data.access_token,
    expiresAt: expiresAt(r.data.expires_in, ctx.now?.() ?? new Date()),
  };
}
