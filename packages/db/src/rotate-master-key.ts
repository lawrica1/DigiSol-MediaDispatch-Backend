/**
 * Master key rotation (runbook R7). Re-seals every value that is encrypted directly with the master key:
 *   - tenant_keys.encrypted_key   (each tenant's data key; channel tokens and other tenant secrets stay as they are)
 *   - users.totp_secret_enc       (authenticator app seeds)
 *   - platform_credentials.value_enc (Super Admin platform app secrets)
 *
 * Run with MASTER_KEY = the new key and MASTER_KEY_PREVIOUS = the retired key(s), after the API and workers have been
 * restarted with the same two settings. All changes happen in one transaction; the job then reads every value back
 * with the new key alone. Prints counts only, never key material.
 *
 * Needs DATABASE_MIGRATION_URL (the database owner). Usage: node dist/rotate-master-key.js [--dry-run]
 */
import { pathToFileURL } from 'node:url';
import { KeyRing } from '@md/core/crypto';
import pg from 'pg';

function need(name: string, env: NodeJS.ProcessEnv): string {
  const v = env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

export interface RotationResult {
  tenantKeys: number;
  totpSeeds: number;
  platformCredentials: number;
  alreadyCurrent: number;
  dryRun: boolean;
}

export async function rotateMasterKey(
  env: NodeJS.ProcessEnv = process.env,
  dryRun = false,
): Promise<RotationResult> {
  const current = need('MASTER_KEY', env);
  const previous = (env.MASTER_KEY_PREVIOUS ?? '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  if (!previous.length)
    throw new Error('MASTER_KEY_PREVIOUS is required: the key(s) the data is sealed with now');
  const ring = new KeyRing(current, previous);
  const onlyNew = new KeyRing(current);
  const db = new pg.Client({ connectionString: need('DATABASE_MIGRATION_URL', env) });
  await db.connect();
  const result: RotationResult = {
    tenantKeys: 0,
    totpSeeds: 0,
    platformCredentials: 0,
    alreadyCurrent: 0,
    dryRun,
  };
  try {
    await db.query('BEGIN');
    const tk = await db.query<{ tenant_id: string; encrypted_key: Buffer }>(
      'SELECT tenant_id, encrypted_key FROM tenant_keys FOR UPDATE',
    );
    for (const r of tk.rows) {
      if (ring.isCurrent(r.encrypted_key, `tenant:${r.tenant_id}`)) {
        result.alreadyCurrent++;
        continue;
      }
      const next = ring.wrapDataKey(r.tenant_id, ring.unwrap(r.tenant_id, r.encrypted_key));
      await db.query('UPDATE tenant_keys SET encrypted_key = $1, updated_at = now() WHERE tenant_id = $2', [
        Buffer.from(next),
        r.tenant_id,
      ]);
      result.tenantKeys++;
    }
    const users = await db.query<{ id: string; totp_secret_enc: Buffer }>(
      'SELECT id, totp_secret_enc FROM users WHERE totp_secret_enc IS NOT NULL FOR UPDATE',
    );
    for (const r of users.rows) {
      const ctx = `totp:${r.id}`;
      if (ring.isCurrent(r.totp_secret_enc, ctx)) {
        result.alreadyCurrent++;
        continue;
      }
      const next = ring.sealPlatform(ring.openPlatform(r.totp_secret_enc, ctx), ctx);
      await db.query('UPDATE users SET totp_secret_enc = $1 WHERE id = $2', [Buffer.from(next), r.id]);
      result.totpSeeds++;
    }
    const creds = await db.query<{ key: string; value_enc: Buffer }>(
      'SELECT key, value_enc FROM platform_credentials FOR UPDATE',
    );
    for (const r of creds.rows) {
      const ctx = `platform-credential:${r.key}`;
      if (ring.isCurrent(r.value_enc, ctx)) {
        result.alreadyCurrent++;
        continue;
      }
      const next = ring.sealPlatform(ring.openPlatform(r.value_enc, ctx), ctx);
      await db.query('UPDATE platform_credentials SET value_enc = $1 WHERE key = $2', [
        Buffer.from(next),
        r.key,
      ]);
      result.platformCredentials++;
    }
    // Read everything back with the new key alone before committing.
    const check = await db.query<{ ctx: string; v: Buffer }>(
      `SELECT 'tenant:' || tenant_id AS ctx, encrypted_key AS v FROM tenant_keys
       UNION ALL SELECT 'totp:' || id, totp_secret_enc FROM users WHERE totp_secret_enc IS NOT NULL
       UNION ALL SELECT 'platform-credential:' || key, value_enc FROM platform_credentials`,
    );
    const stale = check.rows.filter((r) => !onlyNew.isCurrent(r.v, r.ctx)).length;
    if (stale) throw new Error(`${stale} value(s) still not readable with the new key; nothing was changed`);
    await db.query(dryRun ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await db.end();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  rotateMasterKey(process.env, process.argv.includes('--dry-run'))
    .then((r) => console.warn('master key rotation %s', r.dryRun ? '(dry run, rolled back)' : 'committed', r))
    .catch((err: unknown) => {
      console.error('master key rotation failed:', err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
