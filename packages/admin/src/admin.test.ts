import { describe, expect, it } from 'vitest';
import {
  generateKey,
  hashKey,
  isKeyScope,
  KEY_SCOPES,
  keyMatches,
  looksLikeKey,
  parseKey,
} from './tokens.js';
import {
  MAX_ATTEMPTS,
  newWebhookSecret,
  nextDelay,
  signWebhook,
  verifyWebhook,
  webhookHeaders,
} from './signing.js';
import { bucket, FLAG_KEY_RE, flagOn, flagsFor, type FlagRow } from './flags.js';
import { cfAccessSettings, ipAllowed, parseCidrs } from './access.js';
import { credentialEnv, credentialSpec, last4, PLATFORM_CREDENTIALS } from './credentials.js';
import { certificateHtml, coolingOffEnd, dueDate } from './data-requests.js';

describe('API keys and personal tokens', () => {
  it('makes keys that parse back, match their hash and never collide', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const k = generateKey(i % 2 ? 'org' : 'personal');
      expect(parseKey(k.secret)).toEqual({ kind: i % 2 ? 'org' : 'personal', prefix: k.prefix });
      expect(k.secret.startsWith(`${k.prefix}_`)).toBe(true);
      expect(keyMatches(k.secret, k.hash)).toBe(true);
      expect(keyMatches(`${k.secret}x`, k.hash)).toBe(false);
      expect(seen.has(k.prefix)).toBe(false);
      seen.add(k.prefix);
    }
  });

  it('refuses anything that is not one of our keys', () => {
    for (const bad of [
      '',
      'mdk_',
      'mdx_abcdefghijkm_' + 'a'.repeat(43),
      'mdk_ABCDEFGHIJKM_' + 'a'.repeat(43),
      'mdk_abcdefghijkm_short',
    ])
      expect(parseKey(bad)).toBeNull();
    expect(keyMatches('x', 'abc')).toBe(false);
    expect(looksLikeKey('mdp_x')).toBe(true);
    expect(looksLikeKey('eyJhbGciOi')).toBe(false);
    expect(hashKey('a')).toHaveLength(64);
  });

  it('keeps people, money, keys, security and platform powers out of key scopes', () => {
    for (const p of [
      'platform:admin',
      'member:manage',
      'apikey:manage',
      'security:manage',
      'billing:manage',
      'data:delete',
      'channel:connect',
    ])
      expect(isKeyScope(p)).toBe(false);
    for (const p of ['post:create', 'post:view', 'analytics:view', 'webhook:manage', 'inbox:reply'])
      expect(isKeyScope(p)).toBe(true);
    expect(KEY_SCOPES.length).toBeGreaterThan(30);
  });
});

describe('Standard Webhooks signatures', () => {
  // Reference vector published with the Standard Webhooks specification.
  const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
  const id = 'msg_p5jXN8AQM9LWM0D4loKWxJek';
  const ts = 1614265330;
  const body = '{"test": 2432232314}';

  it('matches the specification test vector', () => {
    expect(signWebhook(secret, id, ts, body)).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
  });

  it('verifies, rejects tampering, stale timestamps and wrong secrets, and accepts rotated secrets', () => {
    const h = webhookHeaders(secret, id, ts, body);
    expect(h['content-type']).toBe('application/json');
    expect(verifyWebhook(secret, h, body, ts + 10)).toBe(true);
    expect(verifyWebhook(secret, h, body + ' ', ts)).toBe(false);
    expect(verifyWebhook(secret, h, body, ts + 301)).toBe(false);
    expect(verifyWebhook(secret, h, body, ts - 301)).toBe(false);
    const other = newWebhookSecret();
    expect(verifyWebhook(other, h, body, ts)).toBe(false);
    const both = {
      ...h,
      'webhook-signature': `${signWebhook(other, id, ts, body)} ${h['webhook-signature']}`,
    };
    expect(verifyWebhook(secret, both, body, ts)).toBe(true);
    expect(verifyWebhook(secret, { ...h, 'webhook-signature': 'v2,abc' }, body, ts)).toBe(false);
    expect(verifyWebhook(secret, { ...h, 'webhook-signature': 'v1,' + 'A'.repeat(10) }, body, ts)).toBe(
      false,
    );
    expect(verifyWebhook(secret, { ...h, 'webhook-id': undefined }, body, ts)).toBe(false);
    expect(verifyWebhook(secret, { ...h, 'webhook-timestamp': 'x' }, body, ts)).toBe(false);
  });

  it('makes 32-byte whsec_ secrets and refuses malformed ones', () => {
    const s = newWebhookSecret();
    expect(s).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    expect(() => signWebhook('nope', id, ts, body)).toThrow(/not a webhook secret/);
    expect(() => signWebhook('whsec_' + Buffer.alloc(8).toString('base64'), id, ts, body)).toThrow(
      /24 to 64/,
    );
  });

  it('retries on the schedule (5 s … 24 h) and gives up after ten attempts', () => {
    expect(MAX_ATTEMPTS).toBe(10);
    expect(nextDelay(1)).toBe(5_000);
    expect(nextDelay(2)).toBe(300_000);
    expect(nextDelay(9)).toBe(86_400_000);
    expect(nextDelay(10)).toBeNull();
    expect(nextDelay(0)).toBeNull();
  });
});

describe('feature flags', () => {
  const T1 = '01900000-0000-7000-8000-000000000001';
  const T2 = '01900000-0000-7000-8000-000000000002';
  it('applies the organisation override first, then the global rollout', () => {
    const rows: FlagRow[] = [
      { key: 'studio.video', tenantId: null, enabled: true, rollout: 100 },
      { key: 'studio.video', tenantId: T2, enabled: false, rollout: 100 },
      { key: 'inbox.x', tenantId: null, enabled: false, rollout: 100 },
      { key: 'inbox.x', tenantId: T1, enabled: true, rollout: 0 },
    ];
    expect(flagOn(rows, 'studio.video', T1)).toBe(true);
    expect(flagOn(rows, 'studio.video', T2)).toBe(false);
    expect(flagOn(rows, 'inbox.x', T1)).toBe(true);
    expect(flagOn(rows, 'inbox.x', T2)).toBe(false);
    expect(flagOn(rows, 'unknown.flag', T1)).toBe(false);
    expect(flagsFor(rows, T1)).toEqual(['inbox.x', 'studio.video']);
  });

  it('rolls out to a stable share of organisations', () => {
    const rows: FlagRow[] = [{ key: 'ai.beta', tenantId: null, enabled: true, rollout: 30 }];
    let on = 0;
    for (let i = 0; i < 1000; i++) {
      const t = `01900000-0000-7000-8000-${String(i).padStart(12, '0')}`;
      if (flagOn(rows, 'ai.beta', t)) on++;
      expect(flagOn(rows, 'ai.beta', t)).toBe(bucket('ai.beta', t) < 30);
    }
    expect(on).toBeGreaterThan(240);
    expect(on).toBeLessThan(360);
    expect(flagOn([{ key: 'a.b', tenantId: null, enabled: true, rollout: 0 }], 'a.b', T1)).toBe(false);
    expect(FLAG_KEY_RE.test('studio.video_v2')).toBe(true);
    expect(FLAG_KEY_RE.test('Studio')).toBe(false);
  });
});

describe('Super Admin network checks', () => {
  it('matches IPv4, IPv4-mapped and IPv6 addresses against the allowlist', () => {
    const bl = parseCidrs('197.159.0.0/16, 2001:db8::/32, 10.1.2.3');
    expect(ipAllowed(bl, '197.159.12.4')).toBe(true);
    expect(ipAllowed(bl, '::ffff:197.159.12.4')).toBe(true);
    expect(ipAllowed(bl, '10.1.2.3')).toBe(true);
    expect(ipAllowed(bl, '10.1.2.4')).toBe(false);
    expect(ipAllowed(bl, '2001:db8::1')).toBe(true);
    expect(ipAllowed(bl, '2001:db9::1')).toBe(false);
    expect(ipAllowed(bl, undefined)).toBe(false);
    expect(ipAllowed(bl, 'not-an-ip')).toBe(false);
    expect(() => parseCidrs('nonsense')).toThrow(/bad CIDR/);
    expect(() => parseCidrs('10.0.0.0/40')).toThrow(/bad CIDR/);
  });

  it('derives Cloudflare Access issuer and certificate URL from the team domain', () => {
    expect(cfAccessSettings('https://digisol.cloudflareaccess.com/')).toEqual({
      issuer: 'https://digisol.cloudflareaccess.com',
      certsUrl: 'https://digisol.cloudflareaccess.com/cdn-cgi/access/certs',
    });
    expect(() => cfAccessSettings('evil.example.com')).toThrow();
  });
});

describe('platform credentials', () => {
  it('covers every connector app and shows only the last four characters', () => {
    expect(PLATFORM_CREDENTIALS.map((c) => c.env)).toContain('META_APP_SECRET');
    expect(PLATFORM_CREDENTIALS.every((c) => /^[a-z0-9_]+\.[a-z0-9_]+$/.test(c.key))).toBe(true);
    expect(credentialSpec('meta.app_secret')?.secret).toBe(true);
    expect(last4('abcdef123456')).toBe('3456');
    expect(last4('abc')).toBe('••••');
  });

  it('turns stored rows into environment overrides and skips rows that do not open', () => {
    const errors: string[] = [];
    const env = credentialEnv(
      [
        { key: 'meta.app_id', valueEnc: Buffer.from('ok:123') },
        { key: 'meta.app_secret', valueEnc: Buffer.from('bad') },
        { key: 'unknown.key', valueEnc: Buffer.from('ok:x') },
      ],
      (b, ctx) => {
        const s = Buffer.from(b).toString();
        if (!s.startsWith('ok:') || !ctx.startsWith('platform-credential:')) throw new Error('tampered');
        return s.slice(3);
      },
      (k) => errors.push(k),
    );
    expect(env).toEqual({ META_APP_ID: '123' });
    expect(errors).toEqual(['meta.app_secret']);
  });
});

describe('deletion certificate', () => {
  it('lists what was deleted and kept, and escapes every value', () => {
    const html = certificateHtml({
      request: {
        id: 'r1',
        subjectType: 'contact',
        subjectLabel: '<script>x</script>',
        createdAt: new Date('2026-12-01T10:00:00Z'),
        reason: '',
      },
      organisation: 'Mboa Foods SARL',
      completedAt: new Date('2026-12-02T10:00:00Z'),
      deleted: { contacts: 1, consents: 2 },
      notes: ['note & more'],
      retained: { audit_log: 'kept 2 years' },
    });
    expect(html).toContain('Certificate of data deletion');
    expect(html).toContain('Law No. 2024/017');
    expect(html).toContain('GDPR Article 17');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>x');
    expect(html).toContain('note &amp; more');
    expect(html).toMatch(/consents<\/td><td class="n">2/);
    expect(dueDate('deletion', new Date(0)).getTime()).toBe(30 * 86_400_000);
    expect(dueDate('export', new Date(0)).getTime()).toBe(86_400_000);
    expect(coolingOffEnd(new Date(0)).getTime()).toBe(7 * 86_400_000);
  });
});

describe('refreshing connector registry', () => {
  it('serves the latest good registry and keeps it when a rebuild fails', async () => {
    const make = (n: number) => ({
      mode: `m${n}`,
      available: () => [`p${n}`],
      app: () => n,
      context: () => n,
    });
    let n = 0;
    const errors: unknown[] = [];
    const { refreshingApps } = await import('./credentials.js');
    const apps = refreshingApps(
      make(0),
      async () => {
        n++;
        if (n === 2) throw new Error('db down');
        return make(n);
      },
      0,
      (e) => errors.push(e),
    );
    expect(apps.available()).toEqual(['p0']);
    await apps.refresh();
    expect(apps.mode).toBe('m1');
    expect(apps.app(undefined as never)).toBe(1);
    await apps.refresh();
    expect(apps.context(undefined as never, null)).toBe(1);
    expect(errors).toHaveLength(1);
    apps.stop();
  });

  it('boots on the server settings when the database is not ready, then picks up console values', async () => {
    const { bootApps } = await import('./credentials.js');
    const make = (mode: string) => ({ mode, available: () => [mode], app: () => mode, context: () => mode });
    let ready = false;
    const errors: unknown[] = [];
    const apps = await bootApps(
      async () => {
        if (!ready) throw new Error('database starting');
        return make('console');
      },
      () => make('env'),
      { everyMs: 0, retryMs: 20, onError: (e) => errors.push(e) },
    );
    expect(apps.mode).toBe('env');
    expect(errors).toHaveLength(1);
    ready = true;
    await new Promise((r) => setTimeout(r, 80));
    expect(apps.mode).toBe('console');
    apps.stop();
    const direct = await bootApps(
      async () => make('console'),
      () => make('env'),
      { everyMs: 0, onError: () => undefined },
    );
    expect(direct.mode).toBe('console');
    direct.stop();
  });
});
