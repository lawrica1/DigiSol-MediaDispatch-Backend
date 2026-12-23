/**
 * Resets a person's sign-in factors after a verified request (runbook R8): removes the authenticator app seed,
 * security keys and recovery codes, and ends every session. At the next sign-in, people whose role requires
 * multi-factor sign-in must set up a new factor before they get in. Writes an audit log entry naming the
 * Super Admin who approved and the reason.
 *
 * Needs DATABASE_MIGRATION_URL. Usage:
 *   node dist/reset-mfa.js --email person@example.com --by superadmin@example.com --reason "ID checked on video call, ticket 123"
 */
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';

export interface ResetResult {
  userId: string;
  sessionsEnded: number;
  securityKeys: number;
  recoveryCodes: number;
  hadAuthenticator: boolean;
}

export async function resetMfa(
  ownerUrl: string,
  p: { email: string; by: string; reason: string },
): Promise<ResetResult> {
  if (p.reason.trim().length < 10)
    throw new Error('give a reason of at least 10 characters (how identity was checked)');
  const db = new pg.Client({ connectionString: ownerUrl });
  await db.connect();
  try {
    await db.query('BEGIN');
    const admin = await db.query<{ id: string }>(
      'SELECT id FROM users WHERE lower(email) = lower($1) AND is_super_admin AND deleted_at IS NULL',
      [p.by],
    );
    if (!admin.rows[0]) throw new Error('--by must be an active Super Admin');
    const user = await db.query<{ id: string; totp: boolean }>(
      'SELECT id, totp_enabled_at IS NOT NULL AS totp FROM users WHERE lower(email) = lower($1) AND deleted_at IS NULL FOR UPDATE',
      [p.email],
    );
    const u = user.rows[0];
    if (!u) throw new Error('no active account with that email');
    if (u.id === admin.rows[0].id)
      throw new Error('a Super Admin cannot reset their own factors; ask another');
    await db.query(
      'UPDATE users SET totp_secret_enc = NULL, totp_enabled_at = NULL, totp_last_counter = NULL WHERE id = $1',
      [u.id],
    );
    const keys = await db.query('DELETE FROM webauthn_credentials WHERE user_id = $1', [u.id]);
    const codes = await db.query('DELETE FROM recovery_codes WHERE user_id = $1', [u.id]);
    const sessions = await db.query(
      'UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
      [u.id],
    );
    const result: ResetResult = {
      userId: u.id,
      sessionsEnded: sessions.rowCount ?? 0,
      securityKeys: keys.rowCount ?? 0,
      recoveryCodes: codes.rowCount ?? 0,
      hadAuthenticator: u.totp,
    };
    await db.query(
      `INSERT INTO audit_log (actor_id, actor_type, action, entity_type, entity_id, data)
       VALUES ($1, 'super_admin', 'security.mfa_reset', 'user', $2, $3)`,
      [admin.rows[0].id, u.id, JSON.stringify({ reason: p.reason.trim(), ...result, userId: undefined })],
    );
    await db.query('COMMIT');
    return result;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await db.end();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({
    options: { email: { type: 'string' }, by: { type: 'string' }, reason: { type: 'string' } },
  });
  const url = process.env.DATABASE_MIGRATION_URL;
  if (!url || !values.email || !values.by || !values.reason) {
    console.error(
      'usage: DATABASE_MIGRATION_URL=... node dist/reset-mfa.js --email <person> --by <super admin> --reason "<text>"',
    );
    process.exit(2);
  }
  resetMfa(url, { email: values.email, by: values.by, reason: values.reason })
    .then((r) => console.warn('sign-in factors reset', r))
    .catch((err: unknown) => {
      console.error('reset failed:', err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
