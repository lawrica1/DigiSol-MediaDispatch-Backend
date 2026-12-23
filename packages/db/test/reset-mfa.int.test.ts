import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '../src/index.js';
import { resetMfa } from '../src/reset-mfa.js';
import { seed } from '../src/seed/run.js';
import { createTestDatabase, stopTestContainer, type TestDatabase } from '../src/testing/index.js';

let t: TestDatabase;
let sys: Db;
let person: { id: string; email: string };
let admin: { email: string };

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
  await seed(sys, { SEED_PASSWORD: 'x'.repeat(14) });
  admin = (
    await q<{ email: string }>(
      `UPDATE users SET is_super_admin = true WHERE id = (SELECT id FROM users ORDER BY email LIMIT 1) RETURNING email`,
    )
  )[0]!;
  person = (
    await q<{ id: string; email: string }>('SELECT id, email FROM users WHERE NOT is_super_admin LIMIT 1')
  )[0]!;
  await q(
    `UPDATE users SET totp_secret_enc = '\\x01'::bytea, totp_enabled_at = now(), totp_last_counter = 5 WHERE id = $1`,
    [person.id],
  );
  await q(`INSERT INTO recovery_codes (user_id, code_hash) VALUES ($1, 'h1'), ($1, 'h2')`, [person.id]);
  await q(
    `INSERT INTO webauthn_credentials (user_id, credential_id, public_key, counter, name)
     VALUES ($1, 'cred-1', '\\x02'::bytea, 0, 'Key')`,
    [person.id],
  );
  const s = await sys.tenant.findFirstOrThrow();
  await q(
    `INSERT INTO sessions (user_id, tenant_id, family_id, refresh_token_hash, expires_at, updated_at)
     VALUES ($1, $2, gen_random_uuid(), 'rt-hash', now() + interval '1 day', now())`,
    [person.id, s.id],
  );
});

afterAll(async () => {
  await sys?.$disconnect();
  await t?.drop();
  await stopTestContainer();
});

describe('reset sign-in factors (runbook R8)', () => {
  it('needs a Super Admin, a real reason, and refuses a self-reset', async () => {
    await expect(
      resetMfa(t.ownerUrl, { email: person.email, by: person.email, reason: 'checked on a call' }),
    ).rejects.toThrow(/Super Admin/);
    await expect(
      resetMfa(t.ownerUrl, { email: person.email, by: admin.email, reason: 'ok' }),
    ).rejects.toThrow(/reason/);
    await expect(
      resetMfa(t.ownerUrl, { email: admin.email, by: admin.email, reason: 'checked on a call' }),
    ).rejects.toThrow(/own factors/);
    expect((await q('SELECT 1 FROM recovery_codes WHERE user_id = $1', [person.id])).length).toBe(2);
  });

  it('removes every factor, ends sessions and records who approved and why', async () => {
    const r = await resetMfa(t.ownerUrl, {
      email: person.email.toUpperCase(),
      by: admin.email,
      reason: 'Identity checked on a video call, ticket 42',
    });
    expect(r).toMatchObject({ sessionsEnded: 1, securityKeys: 1, recoveryCodes: 2, hadAuthenticator: true });
    const [u] = await q<{ totp_secret_enc: Buffer | null; totp_enabled_at: Date | null }>(
      'SELECT totp_secret_enc, totp_enabled_at FROM users WHERE id = $1',
      [person.id],
    );
    expect(u).toMatchObject({ totp_secret_enc: null, totp_enabled_at: null });
    expect(
      (await q('SELECT 1 FROM sessions WHERE user_id = $1 AND revoked_at IS NULL', [person.id])).length,
    ).toBe(0);
    const [a] = await q<{ action: string; data: { reason: string } }>(
      `SELECT action, data FROM audit_log WHERE entity_id = $1 AND action = 'security.mfa_reset'`,
      [person.id],
    );
    expect(a?.data.reason).toBe('Identity checked on a video call, ticket 42');
  });
});
