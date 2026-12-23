import { describe, expect, it } from 'vitest';
import { memoryStore } from '@md/payments';
import {
  assertPublicUrl,
  type BlockedUrlError,
  buildProviders,
  guardedLookup,
  isPublicAddress,
  parseGrowthConfig,
  publicFetch,
} from '../src/index.js';

const base = { NODE_ENV: 'development' };

describe('growth config', () => {
  it('defaults to sandbox everywhere outside production', () => {
    const c = parseGrowthConfig(base);
    expect([c.PAYMENTS_MODE, c.SMS_MODE, c.AI_MODE, c.SEO_MODE]).toEqual([
      'sandbox',
      'sandbox',
      'sandbox',
      'sandbox',
    ]);
    expect(c.INVOICE_PREFIX).toBe('DS');
    expect(c.BILLING_TAX_RATE).toBe(0);
  });

  it('refuses sandbox modes in production', () => {
    expect(() => parseGrowthConfig({ NODE_ENV: 'production' })).toThrow(/PAYMENTS_MODE=sandbox/);
    expect(() =>
      parseGrowthConfig({
        NODE_ENV: 'production',
        PAYMENTS_MODE: 'live',
        CAMPAY_ENV: 'live',
        CAMPAY_USERNAME: 'u',
        CAMPAY_PASSWORD: 'p',
        CAMPAY_WEBHOOK_KEY: 'k',
      }),
    ).toThrow(/SMS_MODE=sandbox/);
  });

  it('needs credentials for live modes', () => {
    expect(() => parseGrowthConfig({ ...base, PAYMENTS_MODE: 'live' })).toThrow(/Campay or Fapshi/);
    expect(() => parseGrowthConfig({ ...base, PAYMENTS_MODE: 'live', CAMPAY_USERNAME: 'u' })).toThrow(
      /CAMPAY_PASSWORD, CAMPAY_WEBHOOK_KEY/,
    );
    expect(() =>
      parseGrowthConfig({
        ...base,
        PAYMENTS_MODE: 'live',
        FAPSHI_API_USER: 'u',
        FAPSHI_API_KEY: 'k',
        FAPSHI_WEBHOOK_SECRET: 's',
        STRIPE_ENABLED: 'true',
      }),
    ).toThrow(/STRIPE_SECRET_KEY/);
    expect(() => parseGrowthConfig({ ...base, SMS_MODE: 'live' })).toThrow(/Twilio or Africa/);
    expect(() =>
      parseGrowthConfig({ ...base, SMS_MODE: 'live', TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't' }),
    ).toThrow(/TWILIO_MESSAGING_SERVICE_SID or TWILIO_FROM/);
    expect(() => parseGrowthConfig({ ...base, SMS_MODE: 'live', AT_USERNAME: 'u', AT_API_KEY: 'k' })).toThrow(
      /SMS_WEBHOOK_TOKEN/,
    );
    expect(() => parseGrowthConfig({ ...base, AI_MODE: 'live' })).toThrow(/ANTHROPIC_API_KEY/);
  });

  it('refuses test environments of live providers in production', () => {
    const live = {
      NODE_ENV: 'production',
      SMS_MODE: 'live',
      TWILIO_ACCOUNT_SID: 'AC1',
      TWILIO_AUTH_TOKEN: 't',
      TWILIO_FROM: 'DigiSol',
      AI_MODE: 'live',
      ANTHROPIC_API_KEY: 'k',
      SEO_MODE: 'live',
      PAYMENTS_MODE: 'live',
    };
    expect(() =>
      parseGrowthConfig({ ...live, CAMPAY_USERNAME: 'u', CAMPAY_PASSWORD: 'p', CAMPAY_WEBHOOK_KEY: 'k' }),
    ).toThrow(/CAMPAY_ENV=demo/);
    expect(() =>
      parseGrowthConfig({ ...live, FAPSHI_API_USER: 'u', FAPSHI_API_KEY: 'k', FAPSHI_WEBHOOK_SECRET: 's' }),
    ).toThrow(/FAPSHI_ENV=sandbox/);
    expect(() =>
      parseGrowthConfig({
        ...live,
        CAMPAY_ENV: 'live',
        CAMPAY_USERNAME: 'u',
        CAMPAY_PASSWORD: 'p',
        CAMPAY_WEBHOOK_KEY: 'k',
        STRIPE_ENABLED: 'true',
        STRIPE_SECRET_KEY: 'sk_test_1',
        STRIPE_WEBHOOK_SECRET: 'whsec',
      }),
    ).toThrow(/Stripe test key/);
    expect(() =>
      parseGrowthConfig({
        ...live,
        TWILIO_ACCOUNT_SID: undefined,
        TWILIO_AUTH_TOKEN: undefined,
        AT_ENV: 'sandbox',
        AT_USERNAME: 'u',
        AT_API_KEY: 'k',
        SMS_WEBHOOK_TOKEN: 'x'.repeat(24),
        CAMPAY_ENV: 'live',
        CAMPAY_USERNAME: 'u',
        CAMPAY_PASSWORD: 'p',
        CAMPAY_WEBHOOK_KEY: 'k',
      }),
    ).toThrow(/AT_ENV=sandbox/);
    const ok = parseGrowthConfig({
      ...live,
      CAMPAY_ENV: 'live',
      CAMPAY_USERNAME: 'u',
      CAMPAY_PASSWORD: 'p',
      CAMPAY_WEBHOOK_KEY: 'k',
    });
    expect(ok.PAYMENTS_MODE).toBe('live');
  });

  it('builds sandbox providers that need no credentials', () => {
    const p = buildProviders(parseGrowthConfig(base), {
      store: memoryStore(),
      checkoutBase: 'http://localhost:3000/en/billing/sandbox-checkout',
    });
    expect(Object.keys(p.adapters).sort()).toEqual(['campay', 'fapshi', 'stripe']);
    expect(p.payments.available()).toEqual(['mtn_momo', 'orange_money', 'card']);
    expect(p.smsProviders.map((s) => s.id)).toEqual(['africastalking', 'twilio']);
    expect(p.sandbox).toEqual({ payments: true, sms: true, ai: true, seo: true });
    expect(p.aiProvider.id).toBe('sandbox');
    expect(p.keywords.id).toBe('sandbox');
  });

  it('builds live providers only for configured credentials', () => {
    const c = parseGrowthConfig({
      ...base,
      PAYMENTS_MODE: 'live',
      CAMPAY_USERNAME: 'u',
      CAMPAY_PASSWORD: 'p',
      CAMPAY_WEBHOOK_KEY: 'k',
      SMS_MODE: 'live',
      SMS_PRIMARY: 'twilio',
      TWILIO_ACCOUNT_SID: 'AC1',
      TWILIO_AUTH_TOKEN: 't',
      TWILIO_FROM: 'DigiSol',
      AT_USERNAME: 'u',
      AT_API_KEY: 'k',
      SMS_WEBHOOK_TOKEN: 'x'.repeat(24),
      AI_MODE: 'live',
      ANTHROPIC_API_KEY: 'k',
      SEO_MODE: 'live',
      DATAFORSEO_LOGIN: 'l',
      DATAFORSEO_PASSWORD: 'p',
    });
    const p = buildProviders(c, { store: memoryStore(), checkoutBase: 'x' });
    expect(Object.keys(p.adapters)).toEqual(['campay']);
    expect(p.payments.available()).toEqual(['mtn_momo', 'orange_money']);
    expect(p.smsProviders.map((s) => s.id)).toEqual(['twilio', 'africastalking']);
    expect(p.sandbox).toEqual({ payments: false, sms: false, ai: false, seo: false });
  });

  it('never falls back to sample keyword numbers in live mode without a keyword data account', async () => {
    const p = buildProviders(parseGrowthConfig({ ...base, SEO_MODE: 'live' }), {
      store: memoryStore(),
      checkoutBase: 'x',
    });
    expect(p.keywords.id).toBe('unconfigured');
    expect(p.sandbox.seo).toBe(false);
    await expect(p.keywords.volumes(['ndole'], 'fr')).rejects.toThrow(/not configured/);
  });
});

describe('public fetch', () => {
  it('classifies addresses', () => {
    for (const ip of [
      '10.1.2.3',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '192.168.1.1',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      '::',
      'fd00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '2001:db8::1',
      'not-an-ip',
    ])
      expect(isPublicAddress(ip), ip).toBe(false);
    for (const ip of ['41.202.219.1', '8.8.8.8', '2a00:1450:4001::1', '::ffff:8.8.8.8'])
      expect(isPublicAddress(ip), ip).toBe(true);
  });

  it('refuses schemes, ports, credentials and private targets', async () => {
    const pub = async () => ['41.202.219.1'];
    const reason = (u: string, r = pub) =>
      assertPublicUrl(u, r).then(
        () => 'ok',
        (e: BlockedUrlError) => e.reason,
      );
    expect(await reason('ftp://example.cm/')).toBe('scheme');
    expect(await reason('http://example.cm:8080/')).toBe('port');
    expect(await reason('http://user:pw@example.cm/')).toBe('credentials');
    expect(await reason('http://localhost/')).toBe('private_address');
    expect(await reason('http://metadata.internal/')).toBe('private_address');
    expect(await reason('http://169.254.169.254/latest')).toBe('private_address');
    expect(await reason('http://[::1]/')).toBe('private_address');
    expect(await reason('http://example.cm/', async () => ['41.202.219.1', '10.0.0.5'])).toBe(
      'private_address',
    );
    expect(
      await reason('http://nowhere.cm/', async () => {
        throw new Error('ENOTFOUND');
      }),
    ).toBe('unresolvable');
    expect(await reason('http://empty.cm/', async () => [])).toBe('unresolvable');
    expect(await reason('https://example.cm:443/menu')).toBe('ok');
  });

  it('fails a refused target like a missing host and never follows redirects', async () => {
    const seen: RequestInit[] = [];
    const f = publicFetch(
      async (_u, init) => {
        seen.push(init ?? {});
        return new Response('ok');
      },
      async (h) => (h === 'good.cm' ? ['41.202.219.1'] : ['10.0.0.1']),
    );
    await expect(f('http://bad.cm/')).rejects.toMatchObject({
      cause: { code: 'ENOTFOUND', blocked: 'private_address' },
    });
    expect(await (await f('http://good.cm/')).text()).toBe('ok');
    expect(seen[0]!.redirect).toBe('manual');
  });

  it('refuses a private answer at connection time (DNS rebinding)', async () => {
    const err = await new Promise<NodeJS.ErrnoException | null>((res) =>
      guardedLookup('localhost', {}, (e) => res(e)),
    );
    expect(err?.code).toBe('ENOTFOUND');
    const err2 = await new Promise<NodeJS.ErrnoException | null>((res) =>
      guardedLookup('no-such-host.invalid', {}, (e) => res(e)),
    );
    expect(err2).toBeTruthy();
  });
});
