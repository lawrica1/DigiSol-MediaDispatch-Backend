import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import {
  Browser,
  closeHarness,
  harness,
  ORIGIN,
  SEED_PASSWORD,
  signIn,
  tokenFrom,
  totpNow,
  type Harness,
} from './helpers.js';
import { FakeBotCheck } from '../src/testing/context.js';
import { MAX_FAILED_LOGINS } from '../src/services/auth.js';

let h: Harness;
beforeAll(async () => {
  h = await harness();
});
afterAll(async () => closeHarness(h));

const strong = 'Mboa-Sunrise-Plantain-42';

async function signUp(email: string, org = 'Kribi Fresh Fish') {
  const b = new Browser(h.app);
  await b
    .post('/api/auth/signup', {
      email,
      password: strong,
      name: 'Test Person',
      organisation: org,
      locale: 'en',
      turnstileToken: FakeBotCheck.PASS,
    })
    .expect(202);
  return b;
}

describe('sign-up and email verification', () => {
  it('creates tenant, workspace and owner, but refuses login until the email is confirmed', async () => {
    const b = await signUp('new.owner@example.com');
    const mail = h.ctx.mailer.last('new.owner@example.com');
    expect(mail?.template).toBe('email_verify');
    const r = await b.post('/api/auth/login', { email: 'NEW.owner@example.com ', password: strong });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('forbidden');
    await b
      .post('/api/auth/verify-email', { token: tokenFrom(h.ctx.mailer.last('new.owner@example.com')!.text) })
      .expect(204);
    const ok = await b
      .post('/api/auth/login', { email: 'new.owner@example.com', password: strong })
      .expect(200);
    expect(ok.body.next).toBe('mfa_setup'); // Tenant Owner must enrol 2FA
    const t = await h.ctx.sysDb.tenant.findUniqueOrThrow({ where: { id: ok.body.tenantId } });
    expect(t.name).toBe('Kribi Fresh Fish');
    expect(await h.ctx.sysDb.workspace.count({ where: { tenantId: t.id } })).toBe(1);
    expect(await h.ctx.sysDb.tenantKey.count({ where: { tenantId: t.id } })).toBe(1);
  });

  it('does not reveal existing accounts: same 202, a notice email, no second tenant', async () => {
    const before = await h.ctx.sysDb.tenant.count();
    await signUp('new.owner@example.com', 'Duplicate Org');
    expect(h.ctx.mailer.last('new.owner@example.com')?.template).toBe('signup_existing');
    expect(await h.ctx.sysDb.tenant.count()).toBe(before);
  });

  it('requires the bot check, a 12+ character password and refuses common passwords', async () => {
    const b = new Browser(h.app);
    const base = { email: 'x@example.com', name: 'X', organisation: 'Org', locale: 'en' };
    expect(
      (await b.post('/api/auth/signup', { ...base, password: strong, turnstileToken: 'bad' })).body.error
        .code,
    ).toBe('bot_check_failed');
    const short = await b.post('/api/auth/signup', {
      ...base,
      password: 'short',
      turnstileToken: FakeBotCheck.PASS,
    });
    expect(short.status).toBe(422);
    expect(short.body.error.fields.password).toBeDefined();
    const common = await b.post('/api/auth/signup', {
      ...base,
      password: 'password1234',
      turnstileToken: FakeBotCheck.PASS,
    });
    expect(common.status).toBe(422);
    expect(common.body.error.fields.password).toBe('password_breached');
  });

  it('rejects a used or unknown verification token', async () => {
    const b = new Browser(h.app);
    expect((await b.post('/api/auth/verify-email', { token: 'x'.repeat(40) })).status).toBe(401);
  });
});

describe('password login, lockout and bot check', () => {
  it('gives the same error for unknown email and wrong password', async () => {
    const b = new Browser(h.app);
    const a = await b.post('/api/auth/login', { email: 'nobody@example.com', password: 'whatever-123456' });
    const c = await b.post('/api/auth/login', {
      email: 'creator@demo.example.com',
      password: 'wrong-password-123',
    });
    expect(a.status).toBe(401);
    expect(c.status).toBe(401);
    expect(a.body.error.message).toBe(c.body.error.message);
  });

  it('asks for the bot check after 3 failures and locks after 5', async () => {
    const b = new Browser(h.app);
    const email = 'analyst@demo.example.com';
    await h.ctx.sysDb.user.update({ where: { email }, data: { failedLoginCount: 0, lockedUntil: null } });
    for (let i = 0; i < 3; i++)
      await b.post('/api/auth/login', { email, password: 'wrong-password-123' }).expect(401);
    const noBot = await b.post('/api/auth/login', { email, password: SEED_PASSWORD });
    expect(noBot.body.error.code).toBe('bot_check_failed');
    for (let i = 3; i < MAX_FAILED_LOGINS - 1; i++)
      await b
        .post('/api/auth/login', { email, password: 'wrong-password-123', turnstileToken: FakeBotCheck.PASS })
        .expect(401);
    const locked = await b.post('/api/auth/login', {
      email,
      password: 'wrong-password-123',
      turnstileToken: FakeBotCheck.PASS,
    });
    expect(locked.status).toBe(423);
    const stillLocked = await b.post('/api/auth/login', {
      email,
      password: SEED_PASSWORD,
      turnstileToken: FakeBotCheck.PASS,
    });
    expect(stillLocked.status).toBe(423);
    h.ctx.clock.now = new Date(h.ctx.clock.now.getTime() + 16 * 60_000);
    await b
      .post('/api/auth/login', { email, password: SEED_PASSWORD, turnstileToken: FakeBotCheck.PASS })
      .expect(200);
    const u = await h.ctx.sysDb.user.findUniqueOrThrow({ where: { email } });
    expect(u.failedLoginCount).toBe(0);
    expect(await h.ctx.sysDb.auditLog.count({ where: { action: 'auth.locked', actorId: u.id } })).toBe(1);
  });

  it('rate-limits login attempts per email', async () => {
    const b = new Browser(h.app);
    let last = 0;
    for (let i = 0; i < 12; i++)
      last = (await b.post('/api/auth/login', { email: 'ratelimit@example.com', password: 'whatever-12345' }))
        .status;
    expect(last).toBe(429);
  });
});

describe('sessions: cookies, CSRF, refresh rotation and logout', () => {
  it('sets httpOnly session cookies and a readable CSRF cookie', async () => {
    const r = await request(h.app)
      .post('/api/auth/login')
      .set('Origin', ORIGIN)
      .send({ email: 'creator@demo.example.com', password: SEED_PASSWORD })
      .expect(200);
    const cookies = ([] as string[]).concat(r.headers['set-cookie'] ?? []);
    expect(cookies.find((c) => c.startsWith('md_at='))).toMatch(/HttpOnly/);
    expect(cookies.find((c) => c.startsWith('md_rt='))).toMatch(/Path=\/api\/auth; .*HttpOnly/);
    expect(cookies.find((c) => c.startsWith('md_csrf='))).not.toMatch(/HttpOnly/);
    expect(cookies.every((c) => /SameSite=Lax/.test(c))).toBe(true);
    expect(r.body.accessToken).toBeUndefined();
  });

  it('refuses cookie-authenticated writes without the CSRF header or from another origin', async () => {
    const b = await signIn(h, 'creator@demo.example.com');
    const noHeader = await b.agent.post('/api/auth/logout').set('Origin', ORIGIN);
    expect(noHeader.status).toBe(403);
    expect(noHeader.body.error.code).toBe('csrf_failed');
    const evil = await b.agent
      .post('/api/auth/logout')
      .set('Origin', 'https://evil.example')
      .set('x-csrf-token', b.csrf());
    expect(evil.body.error.code).toBe('csrf_failed');
    await b.post('/api/auth/logout').expect(204);
  });

  it('rotates refresh tokens and revokes the family when an old one is replayed', async () => {
    const b = new Browser(h.app);
    const login = await b
      .post('/api/auth/login', { email: 'creator@demo.example.com', password: SEED_PASSWORD })
      .expect(200);
    const rt1 = /md_rt=([^;]+)/.exec(
      ([] as string[]).concat(login.headers['set-cookie'] ?? []).join(';'),
    )![1]!;
    const r2 = await b.post('/api/auth/refresh').expect(200);
    const rt2 = /md_rt=([^;]+)/.exec(([] as string[]).concat(r2.headers['set-cookie'] ?? []).join(';'))![1]!;
    expect(rt2).not.toBe(rt1);
    await b.get('/api/me').expect(200);
    // Attacker replays the first refresh token.
    const replay = await request(h.app)
      .post('/api/auth/refresh')
      .set('Origin', ORIGIN)
      .set('Cookie', `md_rt=${rt1}`);
    expect(replay.status).toBe(401);
    // The legitimate session is now revoked too.
    expect((await b.get('/api/me')).status).toBe(401);
    expect(
      (await request(h.app).post('/api/auth/refresh').set('Origin', ORIGIN).set('Cookie', `md_rt=${rt2}`))
        .status,
    ).toBe(401);
    expect(
      await h.ctx.sysDb.auditLog.count({ where: { action: 'auth.refresh_reuse_detected' } }),
    ).toBeGreaterThan(0);
  });

  it('keeps the sign-in expiry when tokens rotate (absolute lifetime) and ends an idle session', async () => {
    const t0 = h.ctx.clock.now;
    const b = new Browser(h.app);
    await b
      .post('/api/auth/login', { email: 'creator@demo.example.com', password: SEED_PASSWORD })
      .expect(200);
    const first = await h.ctx.sysDb.session.findFirst({
      where: { user: { email: 'creator@demo.example.com' }, revokedAt: null, replacedById: null },
      orderBy: { createdAt: 'desc' },
    });
    h.ctx.clock.now = new Date(h.ctx.clock.now.getTime() + 60 * 60_000);
    await b.post('/api/auth/refresh').expect(200);
    const second = await h.ctx.sysDb.session.findFirst({
      where: { familyId: first!.familyId, replacedById: null, revokedAt: null },
    });
    expect(second!.expiresAt.getTime()).toBe(first!.expiresAt.getTime());
    // Unused for longer than SESSION_IDLE_HOURS (72 h by default): the refresh is refused and the family ends.
    h.ctx.clock.now = new Date(h.ctx.clock.now.getTime() + 73 * 3_600_000);
    expect((await b.post('/api/auth/refresh')).status).toBe(401);
    expect(await h.ctx.sysDb.session.count({ where: { familyId: first!.familyId, revokedAt: null } })).toBe(
      0,
    );
    h.ctx.clock.now = t0;
  });

  it('gives desktop clients tokens in the body and accepts them as bearer without CSRF', async () => {
    const r = await request(h.app)
      .post('/api/auth/login')
      .set('Origin', ORIGIN)
      .set('x-client', 'desktop')
      .send({ email: 'creator@demo.example.com', password: SEED_PASSWORD })
      .expect(200);
    expect(r.body.accessToken).toBeTypeOf('string');
    await request(h.app).get('/api/me').set('Authorization', `Bearer ${r.body.accessToken}`).expect(200);
    await request(h.app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${r.body.accessToken}`)
      .expect(204);
    await request(h.app).get('/api/me').set('Authorization', `Bearer ${r.body.accessToken}`).expect(401);
  });

  it('lists my devices and signs out another one', async () => {
    const a = await signIn(h, 'community@demo.example.com');
    const other = await signIn(h, 'community@demo.example.com');
    const list = await a.get('/api/sessions').expect(200);
    expect(list.body.length).toBeGreaterThanOrEqual(2);
    const otherSession = list.body.find((s: { current: boolean }) => !s.current);
    await a.delete(`/api/sessions/${otherSession.id}`).expect(204);
    expect((await other.get('/api/me')).status).toBe(401);
    await a.get('/api/me').expect(200);
    await a.delete('/api/sessions/00000000-0000-7000-8000-000000000000').expect(404);
  });
});

describe('second factor', () => {
  it('blocks owner actions until TOTP is enrolled, then requires a code at every sign-in', async () => {
    const b = new Browser(h.app);
    const r = await b
      .post('/api/auth/login', { email: 'owner@demo.example.com', password: SEED_PASSWORD })
      .expect(200);
    expect(r.body.next).toBe('mfa_setup');
    const blocked = await b.get('/api/workspaces');
    expect(blocked.status).toBe(401);
    expect(blocked.body.error.code).toBe('mfa_required');
    const setup = await b.post('/api/auth/totp/setup').expect(200);
    expect(setup.body.uri).toMatch(/^otpauth:\/\/totp\//);
    await b.post('/api/auth/totp/enable', { code: '000000' }).expect(422);
    const en = await b.post('/api/auth/totp/enable', { code: totpNow(setup.body.secret, h.ctx) }).expect(200);
    expect(en.body.recoveryCodes).toHaveLength(10);
    expect(en.body.next).toBe('done');
    await b.get('/api/workspaces').expect(200);
    await b.post('/api/auth/totp/setup').expect(409);

    // Next sign-in needs the code; the same code cannot be replayed.
    const b2 = new Browser(h.app);
    h.ctx.clock.now = new Date(h.ctx.clock.now.getTime() + 60_000);
    expect(
      (await b2.post('/api/auth/login', { email: 'owner@demo.example.com', password: SEED_PASSWORD })).body
        .next,
    ).toBe('mfa');
    await b2.get('/api/workspaces').expect(401);
    await b2.post('/api/auth/mfa/verify', { code: '123456' }).expect(422);
    const code = totpNow(setup.body.secret, h.ctx);
    await b2.post('/api/auth/mfa/verify', { code }).expect(200);
    await b2.get('/api/workspaces').expect(200);
    const b3 = new Browser(h.app);
    await b3
      .post('/api/auth/login', { email: 'owner@demo.example.com', password: SEED_PASSWORD })
      .expect(200);
    await b3.post('/api/auth/mfa/verify', { code }).expect(422); // replay of the same time step

    // A recovery code works exactly once.
    const rc = en.body.recoveryCodes[0] as string;
    await b3.post('/api/auth/mfa/verify', { code: rc.toLowerCase() }).expect(200);
    const b4 = new Browser(h.app);
    await b4
      .post('/api/auth/login', { email: 'owner@demo.example.com', password: SEED_PASSWORD })
      .expect(200);
    await b4.post('/api/auth/mfa/verify', { code: rc }).expect(422);
  });

  it('rate-limits code guessing', async () => {
    const b = new Browser(h.app);
    await b.post('/api/auth/login', { email: 'owner@demo.example.com', password: SEED_PASSWORD }).expect(200);
    let status = 0;
    for (let i = 0; i < 7; i++) status = (await b.post('/api/auth/mfa/verify', { code: '111111' })).status;
    expect(status).toBe(429);
  });
});

describe('magic link and password reset', () => {
  it('signs in once with a magic link and rejects reuse and expiry', async () => {
    const b = new Browser(h.app);
    await b
      .post('/api/auth/magic-link', { email: 'creator@demo.example.com', turnstileToken: FakeBotCheck.PASS })
      .expect(202);
    const token = tokenFrom(h.ctx.mailer.last('creator@demo.example.com')!.text);
    expect((await b.post('/api/auth/magic-link/consume', { token }).expect(200)).body.next).toBe('done');
    await new Browser(h.app).post('/api/auth/magic-link/consume', { token }).expect(401);
    await b
      .post('/api/auth/magic-link', { email: 'nobody@example.com', turnstileToken: FakeBotCheck.PASS })
      .expect(202);
    await b
      .post('/api/auth/magic-link', { email: 'creator@demo.example.com', turnstileToken: FakeBotCheck.PASS })
      .expect(202);
    const t2 = tokenFrom(h.ctx.mailer.last('creator@demo.example.com')!.text);
    h.ctx.clock.now = new Date(h.ctx.clock.now.getTime() + 16 * 60_000);
    await b.post('/api/auth/magic-link/consume', { token: t2 }).expect(401);
  });

  it('resets the password and signs out every device', async () => {
    const before = await signIn(h, 'manager@demo.example.com');
    await before.get('/api/me').expect(200);
    const anon = new Browser(h.app);
    await anon
      .post('/api/auth/password/forgot', {
        email: 'manager@demo.example.com',
        turnstileToken: FakeBotCheck.PASS,
      })
      .expect(202);
    const token = tokenFrom(h.ctx.mailer.last('manager@demo.example.com')!.text);
    // A refused password does not burn the link.
    await anon.post('/api/auth/password/reset', { token, password: 'password1234' }).expect(422);
    await anon.post('/api/auth/password/reset', { token, password: 'A-brand-new-passphrase-9' }).expect(204);
    await anon.post('/api/auth/password/reset', { token, password: 'Another-new-passphrase-9' }).expect(401);
    expect((await before.get('/api/me')).status).toBe(401);
    await anon
      .post('/api/auth/login', { email: 'manager@demo.example.com', password: 'A-brand-new-passphrase-9' })
      .expect(200);
  });
});

describe('errors and headers', () => {
  it('sets security headers and hides the framework', async () => {
    const r = await request(h.app).get('/api/healthz').expect(200);
    expect(r.headers['content-security-policy']).toContain("default-src 'none'");
    expect(r.headers['strict-transport-security']).toContain('max-age=63072000');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['x-powered-by']).toBeUndefined();
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-request-id']).toBeDefined();
  });
  it('returns plain-language JSON errors in English or French', async () => {
    const en = await request(h.app).get('/api/nope').expect(404);
    expect(en.body.error.code).toBe('not_found');
    const fr = await request(h.app).get('/api/nope').set('Accept-Language', 'fr-CM,fr;q=0.9');
    expect(fr.body.error.message).toMatch(/introuvable/);
    const bad = await request(h.app)
      .post('/api/auth/login')
      .set('Origin', ORIGIN)
      .set('content-type', 'application/json')
      .send('{bad');
    expect(bad.status).toBe(422);
    const big = await request(h.app)
      .post('/api/auth/login')
      .set('Origin', ORIGIN)
      .send({ email: 'a@b.c', password: 'x'.repeat(2_000_000) });
    expect(big.status).toBe(413);
  });
  it('is ready when the database answers', async () => {
    await request(h.app).get('/api/readyz').expect(200, { status: 'ready', db: 'ok' });
  });
  it('serves an OpenAPI 3.1 document covering the routes', async () => {
    const r = await request(h.app).get('/api/openapi.json').expect(200);
    expect(r.body.openapi).toBe('3.1.0');
    expect(Object.keys(r.body.paths)).toEqual(
      expect.arrayContaining(['/api/auth/login', '/api/workspaces/{id}', '/api/audit-log']),
    );
  });
});
