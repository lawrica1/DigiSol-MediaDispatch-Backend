// Fresh database for a load run: create, migrate, grant role logins, seed fictional demo data (same steps as the E2E setup).
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(new URL('../../packages/db/package.json', import.meta.url));
const pg = require('pg');
const { Redis } = createRequire(new URL('../../apps/api/package.json', import.meta.url))('ioredis');
const admin = process.env.LOAD_PG_ADMIN_URL ?? 'postgresql://postgres:devpass@localhost:5432/postgres';
const NAME = 'mediadispatch_load';
const c = new pg.Client({ connectionString: admin });
await c.connect();
await c.query(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
await c.query(`CREATE DATABASE ${NAME}`);
await c.end();
const owner = admin.replace(/\/[^/?]+(\?|$)/, `/${NAME}$1`);
const dbDir = path.resolve(import.meta.dirname, '../../packages/db');
const env = { ...process.env, DATABASE_MIGRATION_URL: owner };
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { cwd: dbDir, env, stdio: 'pipe' });
const o = new pg.Client({ connectionString: owner });
await o.connect();
await o.query("ALTER ROLE md_app LOGIN PASSWORD 'apppass'");
await o.query("ALTER ROLE md_system LOGIN PASSWORD 'syspass'");
await o.end();
execFileSync('node', ['dist/seed/run.js'], {
  cwd: dbDir,
  env: {
    ...env,
    DATABASE_SYSTEM_URL: owner,
    SEED_PASSWORD: process.env.LOAD_PASSWORD ?? 'Load-Test-Only-2026!',
  },
  stdio: 'pipe',
});
const r = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379/5');
await r.flushdb();
r.disconnect();
console.log(`database ${NAME} ready`);
