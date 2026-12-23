/**
 * Social sign-in (SDD): Google and Microsoft through OpenID Connect, Facebook through OAuth 2.0 + Graph.
 * Authorization-code flow with PKCE (S256), state and nonce kept in a signed, httpOnly, 10-minute cookie.
 *
 * Account matching: an identity already linked (provider + subject) signs in directly. Otherwise the provider's
 * email is matched to an existing account only when the provider asserts it is verified (Google `email_verified`,
 * Microsoft `xms_edov`, Facebook confirmed email). This closes the "nOAuth" account-takeover pattern. With no
 * matching account the user is sent to sign-up with the email pre-filled; no tenant is created silently.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, SignJWT, type JWTVerifyGetKey } from 'jose';
import { AppError } from '@md/core';
import type { AppContext } from '../context.js';
import { audit } from './audit.js';
import { issueSession, normaliseEmail, type IssuedSession, type RequestMeta } from './auth.js';

export type ProviderId = 'google' | 'microsoft' | 'facebook';

export interface ProviderProfile {
  subject: string;
  email: string | undefined;
  emailVerified: boolean;
  name: string | undefined;
}

export interface OAuthProvider {
  id: ProviderId;
  authorizeUrl(p: { state: string; nonce: string; challenge: string; redirectUri: string }): string;
  /** Exchanges the code and returns the verified profile. Throws on any validation failure. */
  exchange(p: {
    code: string;
    verifier: string;
    nonce: string;
    redirectUri: string;
  }): Promise<ProviderProfile>;
}

interface OidcConfig {
  id: 'google' | 'microsoft';
  clientId: string;
  clientSecret: string;
  authorizeEndpoint: string;
  tokenEndpoint: string;
  jwks: JWTVerifyGetKey;
  /** exact issuer, or a check function for multi-tenant issuers (Microsoft) */
  issuer: string | ((iss: string) => boolean);
  fetchImpl?: typeof fetch;
}

async function postForm(
  fetchImpl: typeof fetch,
  url: string,
  body: Record<string, string>,
): Promise<Record<string, unknown>> {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new AppError('unauthenticated', `token endpoint ${res.status}`);
  return json;
}

export class OidcProvider implements OAuthProvider {
  readonly id: 'google' | 'microsoft';
  constructor(private readonly c: OidcConfig) {
    this.id = c.id;
  }
  authorizeUrl(p: { state: string; nonce: string; challenge: string; redirectUri: string }): string {
    const u = new URL(this.c.authorizeEndpoint);
    u.search = new URLSearchParams({
      client_id: this.c.clientId,
      response_type: 'code',
      scope: 'openid email profile',
      redirect_uri: p.redirectUri,
      state: p.state,
      nonce: p.nonce,
      code_challenge: p.challenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    }).toString();
    return u.toString();
  }
  async exchange(p: {
    code: string;
    verifier: string;
    nonce: string;
    redirectUri: string;
  }): Promise<ProviderProfile> {
    const tok = await postForm(this.c.fetchImpl ?? fetch, this.c.tokenEndpoint, {
      grant_type: 'authorization_code',
      code: p.code,
      redirect_uri: p.redirectUri,
      client_id: this.c.clientId,
      client_secret: this.c.clientSecret,
      code_verifier: p.verifier,
    });
    if (typeof tok.id_token !== 'string') throw new AppError('unauthenticated', 'no id_token');
    const { payload } = await jwtVerify(tok.id_token, this.c.jwks, {
      audience: this.c.clientId,
      ...(typeof this.c.issuer === 'string' ? { issuer: this.c.issuer } : {}),
      algorithms: ['RS256', 'ES256'],
      clockTolerance: 60,
    });
    if (
      typeof this.c.issuer === 'function' &&
      !(typeof payload.iss === 'string' && this.c.issuer(payload.iss))
    )
      throw new AppError('unauthenticated', 'issuer');
    if (payload.nonce !== p.nonce) throw new AppError('unauthenticated', 'nonce');
    const email = typeof payload.email === 'string' ? payload.email : undefined;
    const verified = this.id === 'google' ? payload.email_verified === true : payload.xms_edov === true;
    // Microsoft's stable subject is the object id within the directory (oid + tid); Google's is `sub`.
    const subject =
      this.id === 'microsoft' && typeof payload.oid === 'string'
        ? `${String(payload.tid)}:${payload.oid}`
        : String(payload.sub);
    return {
      subject,
      email,
      emailVerified: verified,
      name: typeof payload.name === 'string' ? payload.name : undefined,
    };
  }
}

export class FacebookProvider implements OAuthProvider {
  readonly id = 'facebook' as const;
  constructor(
    private readonly appId: string,
    private readonly appSecret: string,
    private readonly graphVersion = 'v26.0',
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}
  authorizeUrl(p: { state: string; challenge: string; redirectUri: string }): string {
    const u = new URL(`https://www.facebook.com/${this.graphVersion}/dialog/oauth`);
    u.search = new URLSearchParams({
      client_id: this.appId,
      redirect_uri: p.redirectUri,
      state: p.state,
      scope: 'email,public_profile',
      response_type: 'code',
      code_challenge: p.challenge,
      code_challenge_method: 'S256',
    }).toString();
    return u.toString();
  }
  async exchange(p: { code: string; verifier: string; redirectUri: string }): Promise<ProviderProfile> {
    const tok = await postForm(
      this.fetchImpl,
      `https://graph.facebook.com/${this.graphVersion}/oauth/access_token`,
      {
        client_id: this.appId,
        client_secret: this.appSecret,
        redirect_uri: p.redirectUri,
        code: p.code,
        code_verifier: p.verifier,
      },
    );
    if (typeof tok.access_token !== 'string') throw new AppError('unauthenticated', 'no access token');
    const res = await this.fetchImpl(
      `https://graph.facebook.com/${this.graphVersion}/me?fields=id,name,email`,
      {
        headers: { authorization: `Bearer ${tok.access_token}` },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) throw new AppError('unauthenticated', `graph ${res.status}`);
    const me = (await res.json()) as { id?: string; name?: string; email?: string };
    if (!me.id) throw new AppError('unauthenticated', 'no id');
    // Facebook only returns an email the person has confirmed.
    return { subject: me.id, email: me.email, emailVerified: Boolean(me.email), name: me.name };
  }
}

/** Builds the providers that have credentials configured. */
export function providersFromConfig(env: {
  GOOGLE_CLIENT_ID?: string | undefined;
  GOOGLE_CLIENT_SECRET?: string | undefined;
  MICROSOFT_CLIENT_ID?: string | undefined;
  MICROSOFT_CLIENT_SECRET?: string | undefined;
  MICROSOFT_TENANT?: string | undefined;
  FACEBOOK_APP_ID?: string | undefined;
  FACEBOOK_APP_SECRET?: string | undefined;
}): Partial<Record<ProviderId, OAuthProvider>> {
  const out: Partial<Record<ProviderId, OAuthProvider>> = {};
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET)
    out.google = new OidcProvider({
      id: 'google',
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
      authorizeEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenEndpoint: 'https://oauth2.googleapis.com/token',
      jwks: createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs')),
      issuer: (iss) => iss === 'https://accounts.google.com' || iss === 'accounts.google.com',
    });
  if (env.MICROSOFT_CLIENT_ID && env.MICROSOFT_CLIENT_SECRET) {
    const t = env.MICROSOFT_TENANT ?? 'common';
    out.microsoft = new OidcProvider({
      id: 'microsoft',
      clientId: env.MICROSOFT_CLIENT_ID,
      clientSecret: env.MICROSOFT_CLIENT_SECRET,
      authorizeEndpoint: `https://login.microsoftonline.com/${t}/oauth2/v2.0/authorize`,
      tokenEndpoint: `https://login.microsoftonline.com/${t}/oauth2/v2.0/token`,
      jwks: createRemoteJWKSet(new URL(`https://login.microsoftonline.com/${t}/discovery/v2.0/keys`)),
      issuer: (iss) => /^https:\/\/login\.microsoftonline\.com\/[0-9a-f-]{36}\/v2\.0$/.test(iss),
    });
  }
  if (env.FACEBOOK_APP_ID && env.FACEBOOK_APP_SECRET)
    out.facebook = new FacebookProvider(env.FACEBOOK_APP_ID, env.FACEBOOK_APP_SECRET);
  return out;
}

// ───────────────────────────── Flow state ─────────────────────────────

const STATE_AUD = 'md-oauth-state';

export interface StartResult {
  url: string;
  stateCookie: string;
}

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

export async function start(
  ctx: AppContext,
  providers: Partial<Record<ProviderId, OAuthProvider>>,
  id: ProviderId,
): Promise<StartResult> {
  const p = providers[id];
  if (!p) throw new AppError('not_found', 'provider not configured');
  const state = b64url(randomBytes(24));
  const nonce = b64url(randomBytes(24));
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const redirectUri = `${ctx.config.PUBLIC_API_URL}/api/auth/oauth/${id}/callback`;
  const stateCookie = await new SignJWT({ p: id, s: state, n: nonce, v: verifier })
    .setProtectedHeader({ alg: 'HS256' })
    .setAudience(STATE_AUD)
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(new TextEncoder().encode(ctx.config.JWT_SECRET));
  return { url: p.authorizeUrl({ state, nonce, challenge, redirectUri }), stateCookie };
}

export type CallbackOutcome =
  | { kind: 'session'; session: IssuedSession }
  | { kind: 'signup'; email: string; name: string | undefined }
  | { kind: 'link_required'; email: string | undefined };

export async function callback(
  ctx: AppContext,
  providers: Partial<Record<ProviderId, OAuthProvider>>,
  id: ProviderId,
  q: { code?: string | undefined; state?: string | undefined; error?: string | undefined },
  stateCookie: string | undefined,
  meta: RequestMeta,
): Promise<CallbackOutcome> {
  const p = providers[id];
  if (!p) throw new AppError('not_found', 'provider not configured');
  if (q.error || !q.code || !q.state || !stateCookie)
    throw new AppError('unauthenticated', q.error ?? 'missing code/state');
  let st: Record<string, unknown>;
  try {
    st = (
      await jwtVerify(stateCookie, new TextEncoder().encode(ctx.config.JWT_SECRET), {
        audience: STATE_AUD,
        algorithms: ['HS256'],
      })
    ).payload;
  } catch {
    throw new AppError('unauthenticated', 'state cookie');
  }
  if (st.p !== id || st.s !== q.state || typeof st.n !== 'string' || typeof st.v !== 'string')
    throw new AppError('unauthenticated', 'state mismatch');
  const redirectUri = `${ctx.config.PUBLIC_API_URL}/api/auth/oauth/${id}/callback`;
  const profile = await p.exchange({ code: q.code, verifier: st.v, nonce: st.n, redirectUri });

  const linked = await ctx.sysDb.oAuthIdentity.findUnique({
    where: { provider_subject: { provider: id, subject: profile.subject } },
    include: { user: true },
  });
  let user = linked?.user;
  if (!user && profile.email && profile.emailVerified) {
    const email = normaliseEmail(profile.email);
    user = (await ctx.sysDb.user.findUnique({ where: { email } })) ?? undefined;
    if (!user) return { kind: 'signup', email, name: profile.name };
    await ctx.sysDb.oAuthIdentity.create({
      data: { userId: user.id, provider: id, subject: profile.subject, email },
    });
    await audit(ctx.sysDb, ctx.log, {
      actorId: user.id,
      actorType: 'user',
      action: 'auth.identity_linked',
      data: { provider: id },
      ...meta,
    });
  }
  if (!user) return { kind: 'link_required', email: profile.email };
  if (user.deletedAt) throw new AppError('unauthenticated');
  if (linked)
    await ctx.sysDb.oAuthIdentity.update({ where: { id: linked.id }, data: { lastUsedAt: ctx.now() } });
  if (!user.emailVerifiedAt)
    await ctx.sysDb.user.update({ where: { id: user.id }, data: { emailVerifiedAt: ctx.now() } });
  const session = await issueSession(ctx, user, meta);
  await audit(ctx.sysDb, ctx.log, {
    tenantId: session.tenantId,
    actorId: user.id,
    actorType: 'user',
    action: 'auth.login',
    data: { method: id, next: session.next },
    ...meta,
  });
  return { kind: 'session', session };
}
