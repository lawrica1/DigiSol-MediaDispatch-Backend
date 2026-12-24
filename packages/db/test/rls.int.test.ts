import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createDb, withTenant, type Db } from '../src/index.js';
import { createTestDatabase, stopTestContainer, type TestDatabase } from '../src/testing/index.js';
import { seed } from '../src/seed/run.js';

let t: TestDatabase;
let app: Db;
let sys: Db;
let tenantA: string;
let tenantB: string;
let wsB: string;

async function q(url: string, sql: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await c.query(sql, params);
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  t = await createTestDatabase();
  app = createDb({ url: t.appUrl });
  sys = createDb({ url: t.systemUrl });
  const s = await seed(sys, { SEED_PASSWORD: 'x'.repeat(14) });
  tenantA = s.tenantId;
  const b = await sys.tenant.create({ data: { name: 'Other Agency', slug: 'other-agency' } });
  tenantB = b.id;
  wsB = (await sys.workspace.create({ data: { tenantId: tenantB, name: 'B', slug: 'b', type: 'client' } }))
    .id;
});

afterAll(async () => {
  await app?.$disconnect();
  await sys?.$disconnect();
  await t?.drop();
  await stopTestContainer();
});

describe('row-level security', () => {
  it('returns nothing when no tenant is set (fails closed)', async () => {
    expect(await app.workspace.count()).toBe(0);
    expect(await app.tenant.count()).toBe(0);
  });

  it('shows only the current tenant rows', async () => {
    const rows = await withTenant(app, tenantA, (tx) => tx.workspace.findMany());
    expect(rows.length).toBe(12); // 10 internal + 2 client workspaces (incl. the sample data workspace)
    expect(rows.every((r) => r.tenantId === tenantA)).toBe(true);
    const rowsB = await withTenant(app, tenantB, (tx) => tx.workspace.findMany());
    expect(rowsB.map((r) => r.id)).toEqual([wsB]);
  });

  it('cannot read, update or delete another tenant row even by id', async () => {
    await withTenant(app, tenantA, async (tx) => {
      expect(await tx.workspace.findUnique({ where: { id: wsB } })).toBeNull();
      const upd = await tx.workspace.updateMany({ where: { id: wsB }, data: { name: 'pwned' } });
      expect(upd.count).toBe(0);
      const del = await tx.workspace.deleteMany({ where: { id: wsB } });
      expect(del.count).toBe(0);
    });
    expect((await sys.workspace.findUnique({ where: { id: wsB } }))?.name).toBe('B');
  });

  it('rejects inserting a row for another tenant', async () => {
    await expect(
      withTenant(app, tenantA, (tx) =>
        tx.workspace.create({ data: { tenantId: tenantB, name: 'x', slug: 'x', type: 'client' } }),
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it('does not leak the tenant setting to the next transaction on the same pool', async () => {
    await withTenant(app, tenantA, (tx) => tx.workspace.count());
    expect(await app.workspace.count()).toBe(0);
  });

  it('rejects a non-UUID tenant id before touching the database', async () => {
    await expect(withTenant(app, "x' OR 1=1 --", (tx) => tx.workspace.count())).rejects.toThrow(TypeError);
  });

  it('has RLS enabled, forced and a policy on every table with tenant_id', async () => {
    const r = await q(
      t.ownerUrl,
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
              (SELECT count(*) FROM pg_policies p WHERE p.tablename = c.relname) AS policies
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
          AND EXISTS (SELECT 1 FROM information_schema.columns col WHERE col.table_name = c.relname AND col.column_name = 'tenant_id')`,
    );
    expect(r.rows.length).toBeGreaterThan(45);
    for (const row of r.rows) {
      expect({ table: row.relname, rls: row.relrowsecurity, forced: row.relforcerowsecurity }).toEqual({
        table: row.relname,
        rls: true,
        forced: true,
      });
      expect(Number(row.policies), row.relname).toBeGreaterThan(0);
    }
  });

  it('enforces RLS on the metrics hypertable', async () => {
    const ch = await sys.channel.create({
      data: {
        tenantId: tenantB,
        workspaceId: wsB,
        platform: 'facebook',
        externalAccountId: 'p1',
        name: 'B page',
      },
    });
    await sys.metric.create({
      data: { tenantId: tenantB, channelId: ch.id, name: 'impressions', value: 10, time: new Date() },
    });
    // tenant A has seeded sample metrics of its own; none of tenant B's row may show
    expect(await withTenant(app, tenantA, (tx) => tx.metric.count({ where: { channelId: ch.id } }))).toBe(0);
    expect(await withTenant(app, tenantA, (tx) => tx.metric.count({ where: { tenantId: tenantB } }))).toBe(0);
    expect(await withTenant(app, tenantB, (tx) => tx.metric.count())).toBe(1);
    const ht = await q(
      t.ownerUrl,
      `SELECT count(*)::int AS n FROM timescaledb_information.hypertables WHERE hypertable_name = 'metrics'`,
    );
    expect(ht.rows[0].n).toBe(1);
  });
});

describe('templates', () => {
  it('lets every tenant read DigiSol masters but not create global ones', async () => {
    await sys.template.create({
      data: {
        code: 'TPL-GRP-A1-001',
        name: 'Master',
        unit: 'group',
        activity: 'A1',
        version: '1.0.0',
        data: {},
      },
    });
    expect(await withTenant(app, tenantB, (tx) => tx.template.count())).toBe(1);
    await expect(
      withTenant(app, tenantB, (tx) =>
        tx.template.create({
          data: { code: 'X', name: 'x', unit: 'u', activity: 'A1', version: '1', data: {} },
        }),
      ),
    ).rejects.toThrow();
    await withTenant(app, tenantB, (tx) =>
      tx.template.create({
        data: { tenantId: tenantB, code: 'X', name: 'x', unit: 'u', activity: 'A1', version: '1', data: {} },
      }),
    );
    expect(await withTenant(app, tenantA, (tx) => tx.template.count())).toBe(1);
  });
});

describe('privileges', () => {
  it('keeps audit_log append-only, even for the owner', async () => {
    await sys.auditLog.create({ data: { tenantId: tenantA, actorType: 'system', action: 'test.event' } });
    await expect(q(t.ownerUrl, `UPDATE audit_log SET action = 'x'`)).rejects.toThrow(/append-only/);
    await expect(q(t.ownerUrl, `DELETE FROM audit_log`)).rejects.toThrow(/append-only/);
    await expect(q(t.systemUrl, `DELETE FROM audit_log`)).rejects.toThrow(/permission denied/);
  });

  it('stops the app role from changing reference data or reading inbound webhooks', async () => {
    await expect(q(t.appUrl, `UPDATE plans SET name = 'x'`)).rejects.toThrow(/permission denied/);
    await expect(
      q(t.appUrl, `INSERT INTO roles(name,label,description,rank) VALUES ('analyst','x','x',1)`),
    ).rejects.toThrow(/permission denied/);
    await expect(q(t.appUrl, `SELECT * FROM webhooks_in`)).rejects.toThrow(/permission denied/);
    await expect(q(t.appUrl, `UPDATE post_events SET type = 'x'`)).rejects.toThrow(/permission denied/);
  });

  it('gives the app role no BYPASSRLS and no superuser', async () => {
    const r = await q(
      t.ownerUrl,
      `SELECT rolname, rolbypassrls, rolsuper FROM pg_roles WHERE rolname IN ('md_app','md_system') ORDER BY rolname`,
    );
    expect(r.rows).toEqual([
      { rolname: 'md_app', rolbypassrls: false, rolsuper: false },
      { rolname: 'md_system', rolbypassrls: true, rolsuper: false },
    ]);
  });
});

describe('ids and seed', () => {
  it('generates UUIDv7 in the database', async () => {
    const r = await q(t.ownerUrl, `SELECT uuid_generate_v7()::text AS a, uuid_generate_v7()::text AS b`);
    expect(r.rows[0].a[14]).toBe('7');
    expect(['8', '9', 'a', 'b']).toContain(r.rows[0].a[19]);
  });

  it('is idempotent', async () => {
    const again = await seed(sys, { SEED_PASSWORD: 'x'.repeat(14) });
    expect(again.tenantId).toBe(tenantA);
    expect(await sys.workspace.count({ where: { tenantId: tenantA } })).toBe(12);
    expect(await sys.membership.count({ where: { tenantId: tenantA } })).toBe(11); // 6 people + 5 of them in the sample workspace
    expect(await sys.rolePermission.count()).toBeGreaterThan(100);
  });
});

describe('platform-only tables (0008)', () => {
  it('keeps platform credentials, impersonations, plans and feature flags out of reach of the app role', async () => {
    for (const sql of [
      `SELECT count(*) FROM platform_credentials`,
      `INSERT INTO impersonations (tenant_id, admin_user_id, reason, expires_at) VALUES (uuid_generate_v7(), uuid_generate_v7(), 'checking a problem', now() + interval '5 minutes')`,
      `UPDATE plans SET name = name`,
      `INSERT INTO feature_flags (key, enabled, rollout) VALUES ('x.y', true, 100)`,
    ]) {
      await expect(q(t.appUrl, sql)).rejects.toThrow(/permission denied/);
    }
  });

  it('shows platform-wide flags to every organisation and overrides only to their own', async () => {
    await q(
      t.ownerUrl,
      `INSERT INTO feature_flags (key, enabled, rollout, updated_at) VALUES ('test.global', true, 100, now())`,
    );
    await q(
      t.ownerUrl,
      `INSERT INTO feature_flags (key, tenant_id, enabled, rollout, updated_at) VALUES ('test.global', '${tenantB}', false, 100, now())`,
    );
    const seen = await withTenant(app, tenantA, (tx) =>
      tx.featureFlag.findMany({ where: { key: 'test.global' } }),
    );
    expect(seen.map((f) => f.tenantId)).toEqual([null]);
    const seenB = await withTenant(app, tenantB, (tx) =>
      tx.featureFlag.findMany({ where: { key: 'test.global' } }),
    );
    expect(seenB).toHaveLength(2);
  });

  it('refuses an impersonation longer than 30 minutes or without a real reason', async () => {
    await expect(
      q(
        t.ownerUrl,
        `INSERT INTO impersonations (tenant_id, admin_user_id, reason, expires_at) VALUES (uuid_generate_v7(), uuid_generate_v7(), 'checking a problem', now() + interval '31 minutes')`,
      ),
    ).rejects.toThrow(/impersonations_window_check/);
    await expect(
      q(
        t.ownerUrl,
        `INSERT INTO impersonations (tenant_id, admin_user_id, reason, expires_at) VALUES (uuid_generate_v7(), uuid_generate_v7(), 'look', now() + interval '5 minutes')`,
      ),
    ).rejects.toThrow(/impersonations_reason_check/);
  });
});

describe('reversible migrations', () => {
  it('rolls back every migration (0009 → 0001) with down.sql and re-applies cleanly', async () => {
    const extra = await createTestDatabase();
    try {
      for (const m of [
        '0009_client_contact',
        '0008_admin',
        '0007_growth',
        '0006_engage',
        '0005_creative',
        '0004_publishing',
        '0003_timescale',
        '0002_security',
        '0001_init',
      ]) {
        await q(
          extra.ownerUrl,
          readFileSync(new URL(`../prisma/migrations/${m}/down.sql`, import.meta.url), 'utf8'),
        );
      }
      const left = await q(
        extra.ownerUrl,
        `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'`,
      );
      expect(left.rows[0].n).toBe(0);
      await q(extra.ownerUrl, `DROP EXTENSION IF EXISTS timescaledb`);
      execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
        env: { ...process.env, DATABASE_MIGRATION_URL: extra.ownerUrl },
        stdio: 'pipe',
      });
      const tables = await q(
        extra.ownerUrl,
        `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'`,
      );
      expect(tables.rows[0].n).toBeGreaterThan(60);
    } finally {
      await extra.drop();
    }
  }, 60_000);
});
