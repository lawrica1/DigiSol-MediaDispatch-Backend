import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet } from 'jose';
import { Browser, closeHarness, harness, ORIGIN, SEED_PASSWORD, type Harness } from './helpers.js';
import { SoftKey } from './softkey.js';
import { FacebookProvider, OidcProvider } from '../src/services/oauth.js';
import { createApp } from '../src/app.js';

let h: Harness;
beforeAll(async () => {
  h = await harness();
  await h.ctx.sysDb.user.create({
    data: {
      email: 'root@digisol.example.com',
      name: 'Platform Admin',
      isSuperAdmin: true,
      emailVerifiedAt: new Date(),
      passwordHash: (await h.ctx.sysDb.user.findFirstOrThrow({ where: { email: 'owner@demo.example.com' } }))
        .passwordHash,
    },
  });
});
afterAll(async () => closeHarness(h));

describe('security keys (WebAuthn) for the Super Admin', () => {
  const key = new SoftKey('localhost', 'http://localhost:3000');

  it('makes a new Super Admin enrol a second factor, and a security key completes it with the hk claim', async () => {
    const b = new Browser(h.app);
    const r = await b
      .post('/api/auth/login', { email: 'root@digisol.example.com', password: SEED_PASSWORD })
      .expect(200);
    expect(r.body.next).toBe('mfa_setup');
    const opts = await b.post('/api/auth/webauthn/register/options').expect(200);
    expect(opts.body.rp.id).toBe('localhost');
    expect(opts.body.authenticatorSelection.userVerification).toBe('required');
    const reg = await b
      .post('/api/auth/webauthn/register/verify', { name: 'YubiKey 5', response: key.create(opts.body) })
      .expect(200);
    expect(reg.body.next).toBe('done');
    const s = await h.ctx.sysDb.session.findFirst({
      where: { user: { email: 'root@digisol.example.com' }, mfaMethod: 'webauthn' },
    });
    expect(s).not.toBeNull();
  });

  it('signs in with the key (challenge single-use, counter tracked) and rejects a wrong origin', async () => {
    const b = new Browser(h.app);
    const r = await b
      .post('/api/auth/login', { email: 'root@digisol.example.com', password: SEED_PASSWORD })
      .expect(200);
    expect(r.body.next).toBe('mfa');
    await b.get('/api/me').expect(200);
    // Registering another key now needs a verified session.
    await b.post('/api/auth/webauthn/register/options').expect(401);
    const o1 = await b.post('/api/auth/webauthn/login/options').expect(200);
    await b
      .post('/api/auth/webauthn/login/verify', { response: key.get(o1.body, 'https://evil.example') })
      .expect(422);
    // The challenge was consumed by the failed attempt.
    await b.post('/api/auth/webauthn/login/verify', { response: key.get(o1.body) }).expect(422);
    const o2 = await b.post('/api/auth/webauthn/login/options').expect(200);
    await b.post('/api/auth/webauthn/login/verify', { response: key.get(o2.body) }).expect(200);
    const me = await b.get('/api/me').expect(200);
    expect(me.body.mfaVerified).toBe(true);
    const cred = await h.ctx.sysDb.webauthnCredential.findFirstOrThrow({ where: { name: 'YubiKey 5' } });
    expect(Number(cred.counter)).toBe(key.counter);
  });

  it('refuses a key that belongs to someone else', async () => {
    const b = new Browser(h.app);
    await b
      .post('/api/auth/login', { email: 'root@digisol.example.com', password: SEED_PASSWORD })
      .expect(200);
    const o = await b.post('/api/auth/webauthn/login/options').expect(200);
    const stranger = new SoftKey('localhost', 'http://localhost:3000');
    await b.post('/api/auth/webauthn/login/verify', { response: stranger.get(o.body) }).expect(422);
  });
});

describe('social sign-in (OIDC with PKCE)', () => {
  let signer: CryptoKey;
  let jwks: ReturnType<typeof createLocalJWKSet>;
  let idClaims: Record<string, unknown> = {};
  let app: Express;
  const tokenBodies: URLSearchParams[] = [];

  beforeAll(async () => {
    const kp = await generateKeyPair('RS256');
    signer = kp.privateKey as CryptoKey;
    const pub = { ...(await exportJWK(kp.publicKey)), kid: 'k1', alg: 'RS256' };
    jwks = createLocalJWKSet({ keys: [pub] });
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      tokenBodies.push(init?.body as URLSearchParams);
      const idToken = await new SignJWT(idClaims)
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer('https://accounts.google.com')
        .setAudience('google-client')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(signer);
      return new Response(JSON.stringify({ access_token: 'at', id_token: idToken }), { status: 200 });
    }) as unknown as typeof fetch;
    h.ctx.oauth = {
      google: new OidcProvider({
        id: 'google',
        clientId: 'google-client',
        clientSecret: 's',
        authorizeEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenEndpoint: 'https://oauth2.googleapis.com/token',
        jwks,
        issuer: 'https://accounts.google.com',
        fetchImpl: fakeFetch,
      }),
      facebook: new FacebookProvider('fb-app', 'fb-secret', 'v26.0', (async (url: string | URL | Request) =>
        String(url).includes('/me?')
          ? new Response(JSON.stringify({ id: 'fb-1', name: 'FB User', email: 'creator@demo.example.com' }))
          : new Response(JSON.stringify({ access_token: 'x' }))) as unknown as typeof fetch),
    };
    app = createApp(h.ctx);
  });

  async function flow(provider = 'google') {
    const agent = request.agent(app);
    const start = await agent.get(`/api/auth/oauth/${provider}/start`).expect(302);
    const loc = new URL(start.headers.location as string);
    expect(loc.searchParams.get('code_challenge_method')).toBe('S256');
    const state = loc.searchParams.get('state')!;
    idClaims.nonce = loc.searchParams.get('nonce');
    const cb = await agent.get(`/api/auth/oauth/${provider}/callback?code=abc&state=${state}`).expect(302);
    return { cb, agent, state };
  }

  it('lists configured providers', async () => {
    expect((await request(app).get('/api/auth/oauth/providers').expect(200)).body.sort()).toEqual([
      'facebook',
      'google',
    ]);
  });

  it('signs in an existing user whose verified email matches and links the identity', async () => {
    idClaims = { sub: 'g-123', email: 'Creator@demo.example.com', email_verified: true, name: 'Creator' };
    const { cb, agent } = await flow();
    expect(cb.headers.location).toBe('http://localhost:3000/auth/callback?next=done');
    expect(tokenBodies.at(-1)?.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{64}$/);
    await agent.get('/api/me').expect(200);
    expect(await h.ctx.sysDb.oAuthIdentity.count({ where: { provider: 'google', subject: 'g-123' } })).toBe(
      1,
    );
  });

  it('refuses to match an unverified email (account takeover guard)', async () => {
    idClaims = { sub: 'g-evil', email: 'owner@demo.example.com', email_verified: false };
    const { cb } = await flow();
    expect(cb.headers.location).toContain('/login?error=oauth_link_required');
  });

  it('sends unknown people to sign-up with the email prefilled; creates nothing', async () => {
    idClaims = { sub: 'g-new', email: 'brand.new@example.com', email_verified: true, name: 'Brand New' };
    const before = await h.ctx.sysDb.user.count();
    const { cb } = await flow();
    expect(cb.headers.location).toContain('/signup?email=brand.new%40example.com');
    expect(await h.ctx.sysDb.user.count()).toBe(before);
  });

  it('rejects a forged state, a wrong nonce and a missing state cookie', async () => {
    idClaims = { sub: 'g-123', email: 'creator@demo.example.com', email_verified: true };
    const agent = request.agent(app);
    const start = await agent.get('/api/auth/oauth/google/start').expect(302);
    idClaims.nonce = 'not-the-nonce';
    const state = new URL(start.headers.location as string).searchParams.get('state')!;
    expect(
      (await agent.get(`/api/auth/oauth/google/callback?code=abc&state=${state}`)).headers.location,
    ).toContain('error=oauth_failed');
    expect(
      (await request(app).get('/api/auth/oauth/google/callback?code=abc&state=xyz')).headers.location,
    ).toContain('error=oauth_failed');
    const a2 = request.agent(app);
    await a2.get('/api/auth/oauth/google/start').expect(302);
    expect(
      (await a2.get('/api/auth/oauth/google/callback?code=abc&state=forged')).headers.location,
    ).toContain('error=oauth_failed');
    expect((await request(app).get('/api/auth/oauth/microsoft/start')).status).toBe(404);
  });

  it('signs in through Facebook with a confirmed email', async () => {
    const { cb, agent } = await flow('facebook');
    expect(cb.headers.location).toBe('http://localhost:3000/auth/callback?next=done');
    await agent.get('/api/me').expect(200);
    void ORIGIN;
  });
});
