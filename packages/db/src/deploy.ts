/**
 * One-shot database deployment, run by the `migrate` job before the app starts:
 *   1. applies pending migrations (`prisma migrate deploy`, as the database owner),
 *   2. lets the application roles log in with their passwords (md_app, md_system),
 *   3. runs the idempotent seed (reference data; demo users only when SEED_PASSWORD is set).
 *
 * Needs DATABASE_MIGRATION_URL, MD_APP_DB_PASSWORD, MD_SYSTEM_DB_PASSWORD. Safe to run on every release.
 */
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { createDb } from './client.js';
import { seed } from './seed/run.js';

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

export async function deployDatabase(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const ownerUrl = need('DATABASE_MIGRATION_URL');
  const appPw = need('MD_APP_DB_PASSWORD');
  const sysPw = need('MD_SYSTEM_DB_PASSWORD');
  if (env.NODE_ENV === 'production' && env.SEED_PASSWORD)
    throw new Error('SEED_PASSWORD creates demo accounts and is not allowed in production');

  const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '..');
  execFileSync(join(pkgDir, 'node_modules', '.bin', 'prisma'), ['migrate', 'deploy'], {
    cwd: pkgDir,
    env: { ...env, DATABASE_MIGRATION_URL: ownerUrl },
    stdio: 'inherit',
  });

  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    // Identifiers are fixed; passwords go through format-safe literal quoting by the server.
    for (const [role, pw, limit] of [
      ['md_app', appPw, 100],
      ['md_system', sysPw, 40],
    ] as const) {
      const { rows } = await owner.query<{ q: string }>('SELECT quote_literal($1) AS q', [pw]);
      await owner.query(`ALTER ROLE ${role} LOGIN PASSWORD ${rows[0]!.q} CONNECTION LIMIT ${limit}`);
    }
  } finally {
    await owner.end();
  }

  const db = createDb({ url: ownerUrl });
  try {
    const r = await seed(db, env);
    console.warn(
      `Database ready: ${Object.keys(r.workspaceIds).length} workspaces, ${Object.keys(r.users).length} seeded accounts.`,
    );
  } finally {
    await db.$disconnect();
  }
}

const isMain = import.meta.url === pathToFileURL(process.argv[1] ?? '').href;
if (isMain) {
  deployDatabase().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
