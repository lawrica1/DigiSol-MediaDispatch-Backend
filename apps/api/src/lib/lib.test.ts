import { describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { base32Decode, base32Encode, hotp, newTotpSecret, otpauthUri, totp, verifyTotp } from './totp.js';
import { TokenSigner } from './jwt.js';
import { Limiter } from './rate-limit.js';
import { HibpBreachCheck, LocalBreachCheck } from './breach.js';
import { TurnstileBotCheck, AllowAllBotCheck } from './turnstile.js';
import { MemoryMailer } from './mailer.js';
import { AppError } from '@md/core';

const RFC_SECRET = Buffer.from('12345678901234567890');

describe('TOTP (RFC 4226 / 6238 test vectors)', () => {
  it('matches RFC 4226 HOTP values', () => {
    const expected = [
      '755224',
      '287082',
      '359152',
      '969429',
      '338314',
      '254676',
      '287922',
      '162583',
      '399871',
      '520489',
    ];
    expected.forEach((v, i) => expect(hotp(RFC_SECRET, i)).toBe(v));
  });
  it('matches RFC 6238 SHA-1 values (8 digits)', () => {
    expect(totp(RFC_SECRET, 59_000, 30, 8)).toBe('94287082');
    expect(totp(RFC_SECRET, 1_111_111_109_000, 30, 8)).toBe('07081804');
    expect(totp(RFC_SECRET, 20_000_000_000_000, 30, 8)).toBe('65353130');
  });
  it('accepts ±1 step of drift and rejects others and malformed codes', () => {
    const at = 1_800_000_000_000;
    const code = totp(RFC_SECRET, at);
    expect(verifyTotp(RFC_SECRET, code, at)).toBe(Math.floor(at / 30_000));
    expect(verifyTotp(RFC_SECRET, code, at + 30_000)).not.toBeNull();
    expect(verifyTotp(RFC_SECRET, code, at + 90_000)).toBeNull();
    expect(verifyTotp(RFC_SECRET, '12345', at)).toBeNull();
    expect(verifyTotp(RFC_SECRET, 'abcdef', at)).toBeNull();
  });
  it('round-trips base32 and builds otpauth URIs', () => {
    const b = randomBytes(20);
    expect(base32Decode(base32Encode(b))).toEqual(b);
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(() => base32Decode('1!')).toThrow();
    expect(newTotpSecret()).toMatch(/^[A-Z2-7]{32}$/);
    expect(otpauthUri('ABC', 'a@b.c')).toContain(
      'otpauth://totp/DigiSol%20MediaDispatch%3Aa%40b.c?secret=ABC',
    );
  });
});

describe('access tokens', () => {
  it('signs and verifies claims and rejects tampering, other keys and expiry', async () => {
    const s = new TokenSigner('x'.repeat(32), 60);
    const t = await s.sign({ sub: 'u', sid: 's', tid: 't', mfa: true, sa: false });
    expect(await s.verify(t)).toEqual({ sub: 'u', sid: 's', tid: 't', mfa: true, sa: false });
    expect(await new TokenSigner('y'.repeat(32), 60).verify(t)).toBeNull();
    expect(await s.verify(t.slice(0, -2) + 'AA')).toBeNull();
    expect(await s.verify('not.a.jwt')).toBeNull();
    const expired = await new TokenSigner('x'.repeat(32), -10).sign({
      sub: 'u',
      sid: 's',
      mfa: false,
      sa: false,
    });
    expect(await s.verify(expired)).toBeNull();
    const noTenant = await s.sign({ sub: 'u', sid: 's', mfa: false, sa: true });
    expect((await s.verify(noTenant))?.tid).toBeUndefined();
  });
});

describe('rate limiter', () => {
  it('allows the quota then throws rate_limited with a retry time, and resets', async () => {
    const l = new Limiter({ t: { points: 2, duration: 60 } });
    await l.hit('t', 'k');
    await l.hit('t', 'k');
    await expect(l.hit('t', 'k')).rejects.toMatchObject({ code: 'rate_limited' });
    await l.reset('t', 'k');
    await l.hit('t', 'k');
    await l.hit('t', 'other');
    await expect(l.hit('nope', 'k')).rejects.toThrow(/unknown rate limit/);
  });
  it('maps only limiter rejections to AppError', async () => {
    const err = await new Limiter({ t: { points: 0, duration: 60 } }).hit('t', 'k').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
  });
});

describe('breached passwords', () => {
  it('blocks common passwords locally', async () => {
    const c = new LocalBreachCheck();
    expect(await c.isBreached('Password1234')).toBe(true);
    expect(await c.isBreached('correct horse battery staple 9')).toBe(false);
  });
  it('queries HIBP with only a 5-character prefix and matches the suffix', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toMatch(/\/range\/[0-9A-F]{5}$/);
      // SHA-1("password") = 5BAA61E4C9B93F3F0682250B6CF8331B7EE68FD8
      return new Response(
        '1E4C9B93F3F0682250B6CF8331B7EE68FD8:3861493\r\n0000000000000000000000000000000000:0',
        { status: 200 },
      );
    });
    const c = new HibpBreachCheck(fetchImpl as unknown as typeof fetch);
    expect(await c.isBreached('password')).toBe(true);
    expect(await c.isBreached('something else entirely')).toBe(false);
  });
  it('does not block sign-up when HIBP is down', async () => {
    const c = new HibpBreachCheck((async () => {
      throw new Error('down');
    }) as unknown as typeof fetch);
    expect(await c.isBreached('x')).toBe(false);
    const c2 = new HibpBreachCheck(
      (async () => new Response('', { status: 503 })) as unknown as typeof fetch,
    );
    expect(await c2.isBreached('x')).toBe(false);
    expect(await new LocalBreachCheck(c).isBreached('fine-password-123')).toBe(false);
  });
});

describe('Turnstile', () => {
  it('posts the token and secret and fails closed', async () => {
    const calls: URLSearchParams[] = [];
    const ok = new TurnstileBotCheck('sec', (async (_u: unknown, init?: RequestInit) => {
      calls.push(init?.body as URLSearchParams);
      return new Response(JSON.stringify({ success: true }));
    }) as unknown as typeof fetch);
    expect(await ok.verify('tok', '1.2.3.4')).toBe(true);
    expect(calls[0]?.get('secret')).toBe('sec');
    expect(calls[0]?.get('remoteip')).toBe('1.2.3.4');
    expect(await ok.verify(undefined, undefined)).toBe(false);
    expect(await ok.verify('x'.repeat(3000), undefined)).toBe(false);
    const bad = new TurnstileBotCheck(
      'sec',
      (async () => new Response(JSON.stringify({ success: false }))) as unknown as typeof fetch,
    );
    expect(await bad.verify('tok', undefined)).toBe(false);
    const down = new TurnstileBotCheck('sec', (async () => {
      throw new Error('net');
    }) as unknown as typeof fetch);
    expect(await down.verify('tok', undefined)).toBe(false);
    const http500 = new TurnstileBotCheck(
      'sec',
      (async () => new Response('', { status: 500 })) as unknown as typeof fetch,
    );
    expect(await http500.verify('tok', undefined)).toBe(false);
    expect(await new AllowAllBotCheck().verify()).toBe(true);
  });
});

describe('memory mailer', () => {
  it('keeps messages and returns the last one per recipient', async () => {
    const m = new MemoryMailer();
    await m.send({ to: 'a@x', subject: 's', text: '1', template: 't' });
    await m.send({ to: 'b@x', subject: 's', text: '2', template: 't' });
    expect(m.last('a@x')?.text).toBe('1');
    expect(m.last()?.text).toBe('2');
  });
});

describe('session cookie names', () => {
  it('use the __Host- and __Secure- prefixes over HTTPS and plain names on http://localhost', async () => {
    const { cookieNames } = await import('../http/cookies.js');
    expect(cookieNames({ COOKIE_SECURE: true, COOKIE_DOMAIN: undefined })).toEqual({
      access: '__Host-md_at',
      refresh: '__Secure-md_rt',
      csrf: '__Host-md_csrf',
      oauth: '__Secure-md_oauth',
    });
    expect(cookieNames({ COOKIE_SECURE: true, COOKIE_DOMAIN: 'example.com' }).access).toBe('__Secure-md_at');
    expect(cookieNames({ COOKIE_SECURE: false, COOKIE_DOMAIN: undefined }).access).toBe('md_at');
  });
});
