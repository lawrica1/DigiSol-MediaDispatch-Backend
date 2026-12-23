/** Shared Meta Graph API pieces for Facebook, Instagram and WhatsApp (Graph v26.0). */
import type { ErrorKind } from '../errors.js';
import { call, oauthUrl, type CallOptions } from '../http.js';
import type { ConnectorContext, PlatformApp, PlatformId } from '../types.js';

export const GRAPH_VERSION = 'v26.0';
export const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;

interface MetaErrorBody {
  error?: { code?: number; error_subcode?: number; type?: string; message?: string; is_transient?: boolean };
}

/** Meta error codes → kind. https://developers.facebook.com/docs/graph-api/guides/error-handling */
export function classifyMeta(_status: number, body: unknown): { kind: ErrorKind; code?: number } | undefined {
  const e = (body as MetaErrorBody)?.error;
  if (!e?.code) return undefined;
  const c = e.code;
  if (c === 190 || c === 102 || c === 463 || c === 467) return { kind: 'auth', code: c };
  if (c === 10 || (c >= 200 && c <= 299)) return { kind: 'permission', code: c };
  if ([4, 17, 32, 613, 80001, 80002, 80004, 80006, 80007, 130429, 131048, 131056].includes(c))
    return { kind: 'rate_limit', code: c };
  if (c === 9 || c === 368) return { kind: 'policy', code: c };
  if (c === 1 || c === 2 || e.is_transient) return { kind: 'platform', code: c };
  return { kind: 'validation', code: c };
}

export function graph<T>(
  platform: PlatformId,
  ctx: ConnectorContext,
  path: string,
  token: string,
  opts: CallOptions = {},
) {
  const url = path.startsWith('http') ? path : `${GRAPH}${path}`;
  return call<T>(platform, ctx, url, {
    ...opts,
    headers: { authorization: `Bearer ${token}`, ...opts.headers },
    classify: classifyMeta,
  });
}

export function facebookAuthorizeUrl(
  scopes: readonly string[],
  state: string,
  challenge: string,
  app: PlatformApp,
  extra: Record<string, string> = {},
) {
  return oauthUrl(`https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth`, {
    client_id: app.clientId,
    redirect_uri: app.redirectUri,
    state,
    response_type: 'code',
    scope: scopes.join(','),
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...extra,
  });
}

/** Code → short-lived user token → long-lived user token (about 60 days). */
export async function facebookUserToken(
  platform: PlatformId,
  code: string,
  verifier: string,
  ctx: ConnectorContext,
) {
  const q = new URLSearchParams({
    client_id: ctx.app.clientId,
    client_secret: ctx.app.clientSecret,
    redirect_uri: ctx.app.redirectUri,
    code,
    code_verifier: verifier,
  });
  const short = await call<{ access_token: string }>(platform, ctx, `${GRAPH}/oauth/access_token?${q}`, {
    classify: classifyMeta,
  });
  const l = new URLSearchParams({
    grant_type: 'fb_exchange_token',
    client_id: ctx.app.clientId,
    client_secret: ctx.app.clientSecret,
    fb_exchange_token: short.data.access_token,
  });
  const long = await call<{ access_token: string; expires_in?: number }>(
    platform,
    ctx,
    `${GRAPH}/oauth/access_token?${l}`,
    {
      classify: classifyMeta,
    },
  );
  return long.data;
}

export interface PageAccount {
  id: string;
  name: string;
  access_token: string;
  tasks?: string[];
  picture?: { data?: { url?: string } };
  instagram_business_account?: { id: string; username?: string; name?: string; profile_picture_url?: string };
}

export async function listPages(
  platform: PlatformId,
  ctx: ConnectorContext,
  userToken: string,
): Promise<PageAccount[]> {
  const fields =
    'id,name,access_token,tasks,picture{url},instagram_business_account{id,username,name,profile_picture_url}';
  const r = await graph<{ data: PageAccount[] }>(
    platform,
    ctx,
    `/me/accounts?fields=${encodeURIComponent(fields)}&limit=100`,
    userToken,
  );
  return r.data.data;
}

export const unix = (d: Date) => Math.floor(d.getTime() / 1000);
