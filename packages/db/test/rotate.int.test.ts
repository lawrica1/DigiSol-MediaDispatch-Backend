import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KeyRing } from '@md/core/crypto';
import { createDb, type Db } from '../src/index.js';
import { rotateMasterKey } from '../src/rotate-master-key.js';
import { seed } from '../src/seed/run.js';
import { createTestDatabase, stopTestContainer, type TestDatabase } from '../src/testing/index.js';

let t: TestDatabase;
let sys: Db;
const oldKey = randomBytes(32).toString('base64');
const newKey = randomBytes(32).toString('base64');
const old = new KeyRing(oldKey);
let tenantIds: string[] = [];
let userId = '';
const dataKeys = new Map<string, Buffer>();

async function q<T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: t.ownerUrl });
  await c.connect();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  t = await createTestDatabase();
  sys = createDb({ url: t.systemUrl });
  const s = await seed(sys, { SEED_PASSWORD: 'x'.repeat(14) });
  const other = await sys.tenant.create({ data: { name: 'Other Agency', slug: 'other-agency' } });
  tenantIds = [s.tenantId, other.id];
  for (const id of tenantIds) {
    const { plain, wrapped } = old.newDataKey(id);
    dataKeys.set(id, plain);
    await q(
      `INSERT INTO tenant_keys (tenant_id, encrypted_key, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (tenant_id) DO UPDATE SET encrypted_key = EXCLUDED.encrypted_key`,
      [id, Buffer.from(wrapped)],
    );
  }
  userId = (await q<{ id: string }>('SELECT id FROM users ORDER BY created_at LIMIT 1'))[0]!.id;
  await q('UPDATE users SET totp_secret_enc = $1 WHERE id = $2', [
    Buffer.from(old.sealPlatform('JBSWY3DPEHPK3PXP', `totp:${userId}`)),
    userId,
  ]);
  await q(`INSERT INTO platform_credentials (key, value_enc, last4) VALUES ('meta.app_secret', $1, 'cret')`, [
    Buffer.from(old.sealPlatform('meta-app-secret', 'platform-credential:meta.app_secret')),
  ]);
});

afterAll(async () => {
  await sys?.$disconnect();
  await t?.drop();
  await stopTestContainer();
});

describe('master key rotation', () => {
  const env = () => ({ DATABASE_MIGRATION_URL: t.ownerUrl, MASTER_KEY: newKey, MASTER_KEY_PREVIOUS: oldKey });

  it('refuses to run without the retired key, and refuses a wrong one without changing anything', async () => {
    await expect(rotateMasterKey({ DATABASE_MIGRATION_URL: t.ownerUrl, MASTER_KEY: newKey })).rejects.toThrow(
      /MASTER_KEY_PREVIOUS/,
    );
    const before = await q<{ encrypted_key: Buffer }>(
      'SELECT encrypted_key FROM tenant_keys ORDER BY tenant_id',
    );
    await expect(
      rotateMasterKey({ ...env(), MASTER_KEY_PREVIOUS: randomBytes(32).toString('base64') }),
    ).rejects.toThrow();
    const after = await q<{ encrypted_key: Buffer }>(
      'SELECT encrypted_key FROM tenant_keys ORDER BY tenant_id',
    );
    expect(after.map((r) => r.encrypted_key.toString('hex'))).toEqual(
      before.map((r) => r.encrypted_key.toString('hex')),
    );
  });

  it('dry run changes nothing', async () => {
    const r = await rotateMasterKey(env(), true);
    expect(r).toMatchObject({ dryRun: true, totpSeeds: 1, platformCredentials: 1 });
    const [row] = await q<{ encrypted_key: Buffer }>(
      'SELECT encrypted_key FROM tenant_keys WHERE tenant_id = $1',
      [tenantIds[0]],
    );
    expect(old.unwrap(tenantIds[0]!, row!.encrypted_key)).toEqual(dataKeys.get(tenantIds[0]!));
  });

  it('re-seals every master-key value so the new key alone reads it, keeping tenant data keys unchanged', async () => {
    const r = await rotateMasterKey(env());
    expect(r.tenantKeys).toBeGreaterThanOrEqual(2);
    expect(r).toMatchObject({ totpSeeds: 1, platformCredentials: 1, dryRun: false });
    const ring = new KeyRing(newKey);
    for (const id of tenantIds) {
      const [row] = await q<{ encrypted_key: Buffer }>(
        'SELECT encrypted_key FROM tenant_keys WHERE tenant_id = $1',
        [id],
      );
      expect(ring.unwrap(id, row!.encrypted_key)).toEqual(dataKeys.get(id));
      expect(() => old.unwrap(id, row!.encrypted_key)).toThrow();
    }
    const [u] = await q<{ totp_secret_enc: Buffer }>('SELECT totp_secret_enc FROM users WHERE id = $1', [
      userId,
    ]);
    expect(ring.openPlatform(u!.totp_secret_enc, `totp:${userId}`)).toBe('JBSWY3DPEHPK3PXP');
    const [c] = await q<{ value_enc: Buffer }>(
      `SELECT value_enc FROM platform_credentials WHERE key = 'meta.app_secret'`,
    );
    expect(ring.openPlatform(c!.value_enc, 'platform-credential:meta.app_secret')).toBe('meta-app-secret');
  });

  it('is safe to run again', async () => {
    const r = await rotateMasterKey(env());
    expect(r).toMatchObject({ tenantKeys: 0, totpSeeds: 0, platformCredentials: 0 });
    expect(r.alreadyCurrent).toBeGreaterThanOrEqual(4);
  });
});
