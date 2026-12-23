/**
 * Test database helper shared by integration suites. Creates an isolated database per suite on either an existing
 * server (TEST_PG_ADMIN_URL, e.g. the CI service container) or a Testcontainers TimescaleDB container, applies all
 * migrations as the owner, and returns md_app / md_system connection strings.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export interface TestDatabase {
  ownerUrl: string;
  appUrl: string;
  systemUrl: string;
  drop: () => Promise<void>;
}

let container: { stop: () => Promise<unknown>; getConnectionUri: () => string } | undefined;

async function adminUrl(): Promise<string> {
  if (process.env.TEST_PG_ADMIN_URL) return process.env.TEST_PG_ADMIN_URL;
  if (!container) {
    const { PostgreSqlContainer } = await import('@testcontainers/postgresql');
    container = await new PostgreSqlContainer('timescale/timescaledb:2.24.0-pg16')
      .withPassword('test')
      .start();
  }
  return container.getConnectionUri();
}

function withDb(url: string, db: string, user?: string, password?: string): string {
  const u = new URL(url);
  u.pathname = `/${db}`;
  if (user) u.username = user;
  if (password) u.password = password;
  return u.toString();
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const admin = await adminUrl();
  const name = `md_test_${randomBytes(6).toString('hex')}`;
  const client = new pg.Client({ connectionString: admin });
  await client.connect();
  await client.query(`CREATE DATABASE ${name}`);
  await client.end();
  const ownerUrl = withDb(admin, name);
  // Run Prisma's JS entry with node: the .bin shim is a shell script that Windows cannot exec.
  execFileSync(
    process.execPath,
    [resolve(pkgRoot, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy'],
    {
      cwd: pkgRoot,
      env: { ...process.env, DATABASE_MIGRATION_URL: ownerUrl },
      stdio: 'pipe',
    },
  );
  // Roles are cluster-wide and suites in different packages run at the same time, so every suite must set the
  // same password: a random one per suite made a suite's later connections fail once another suite had started.
  // The password is derived from the test server address (test servers only; never a production database).
  const pw = 'test_' + createHash('sha256').update(`md-test-roles:${admin}`).digest('hex').slice(0, 24);
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  await owner.query(`ALTER ROLE md_app LOGIN PASSWORD '${pw}'`);
  await owner.query(`ALTER ROLE md_system LOGIN PASSWORD '${pw}'`);
  await owner.end();
  return {
    ownerUrl,
    appUrl: withDb(admin, name, 'md_app', pw),
    systemUrl: withDb(admin, name, 'md_system', pw),
    drop: async () => {
      const c = new pg.Client({ connectionString: admin });
      await c.connect();
      await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await c.end();
    },
  };
}

export async function stopTestContainer(): Promise<void> {
  if (container) await container.stop();
  container = undefined;
}
