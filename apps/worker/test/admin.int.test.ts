/**
 * 3.6 worker jobs against Postgres (RLS): a signed webhook attempt, a data export that notifies the
 * organisation's endpoints when done, the safety-net re-queue of overdue work, and the heartbeat.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, withTenant, type Db } from '@md/db';
import { createTestDatabase, type TestDatabase } from '@md/db/testing';
import { seed, type SeedResult } from '@md/db/seed';
import { KeyRing } from '@md/core/crypto';
import { MemoryStorage } from '@md/media';
import { newWebhookSecret, sealSecret, verifyWebhook, type FetchLike } from '@md/admin';
import type { AdminPayload } from '@md/publishing';
import { emitFromWorker, heartbeat, requeueDue, runAdminJob, type AdminDeps } from '../src/admin.js';

const silent = { info() {}, warn() {}, error() {} };
const keys = new KeyRing(randomBytes(32).toString('base64'));
let tdb: TestDatabase;
let db: Db;
let sysDb: Db;
let s: SeedResult;
let d: AdminDeps;
let secret: string;
const clock = { now: new Date() };
const queued: { name: string; data: AdminPayload; opts?: { jobId?: string; delay?: number } }[] = [];
const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
let reply = 200;

beforeAll(async () => {
  tdb = await createTestDatabase();
  sysDb = createDb({ url: tdb.systemUrl });
  s = await seed(sysDb, { SEED_PASSWORD: 'Seeded-Demo-Pass-2026' });
  db = createDb({ url: tdb.appUrl });
  const fetch: FetchLike = async (url, init) => {
    sent.push({ url, headers: init.headers, body: init.body });
    return { status: reply, text: async () => 'ok' };
  };
  d = {
    db,
    sysDb,
    keys,
    fetch,
    adminQueue: {
      add: async (name, data, opts) => void queued.push({ name, data, ...(opts ? { opts } : {}) }),
    } as AdminDeps['adminQueue'],
    storage: new MemoryStorage(),
    pdf: async (html) => Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from(html)]),
    log: silent,
    now: () => clock.now,
    audit: async (e) => {
      await sysDb.auditLog.create({
        data: {
          tenantId: e.tenantId,
          actorType: 'system',
          action: e.action,
          entityType: 'data_request',
          entityId: e.entityId,
          data: e.data as object,
        },
      });
    },
  };
  secret = newWebhookSecret();
  await withTenant(db, s.tenantId, async (tx) => {
    const ep = await tx.webhookOut.create({
      data: {
        tenantId: s.tenantId,
        url: 'https://hooks.example.test/md',
        secretEnc: Buffer.alloc(0),
        events: ['post.published', 'data_request.completed'],
      },
    });
    await tx.webhookOut.update({
      where: { id: ep.id },
      data: { secretEnc: Buffer.from(await sealSecret(tx, keys, s.tenantId, ep.id, secret)) },
    });
  });
}, 120_000);

afterAll(async () => {
  await db?.$disconnect();
  await sysDb?.$disconnect();
  await tdb?.drop();
});

describe('admin jobs', () => {
  it('emits an event from a worker job and delivers it signed', async () => {
    await emitFromWorker(d, s.tenantId, 'post.published', { postId: 'p-1' });
    const job = queued.find((j) => j.data.task === 'webhook')!;
    expect(job.opts?.jobId).toMatch(/^wh-.+-1$/);
    expect(await runAdminJob(d, job.data)).toBe('delivered');
    const msg = sent.at(-1)!;
    expect(msg.url).toBe('https://hooks.example.test/md');
    expect(verifyWebhook(secret, msg.headers, msg.body, Math.floor(clock.now.getTime() / 1000))).toBe(true);
    expect(JSON.parse(msg.body)).toMatchObject({ type: 'post.published', data: { postId: 'p-1' } });
  });

  it('never fails the job that caused an event, even when sending cannot start', async () => {
    const broken = { ...d, db: createDb({ url: 'postgresql://nobody:x@127.0.0.1:1/none' }) };
    await expect(
      emitFromWorker(broken, s.tenantId, 'post.published', { postId: 'p-2' }),
    ).resolves.toBeUndefined();
    await broken.db.$disconnect();
  });

  it('runs a data export and tells the organisation’s endpoints it is ready', async () => {
    const r = await withTenant(db, s.tenantId, (tx) =>
      tx.dataRequest.create({
        data: {
          tenantId: s.tenantId,
          kind: 'export',
          subjectType: 'tenant',
          subjectLabel: 'DigiSol Group',
          requestedBy: s.users.owner,
          dueAt: new Date(Date.now() + 30 * 86_400_000),
        },
      }),
    );
    queued.length = 0;
    expect(await runAdminJob(d, { task: 'data-request', tenantId: s.tenantId, requestId: r.id })).toBe(
      'done',
    );
    const row = await sysDb.dataRequest.findUniqueOrThrow({ where: { id: r.id } });
    expect(row.resultKey).toMatch(new RegExp(`^data-exports/${s.tenantId}/`));
    const note = queued.find((j) => j.data.task === 'webhook')!;
    expect(await runAdminJob(d, note.data)).toBe('delivered');
    expect(JSON.parse(sent.at(-1)!.body)).toMatchObject({
      type: 'data_request.completed',
      data: { requestId: r.id, kind: 'export', status: 'done' },
    });
  });

  it('re-queues webhook retries that are overdue and data requests whose time has come', async () => {
    reply = 500;
    await emitFromWorker(d, s.tenantId, 'post.published', { postId: 'p-3' });
    const first = queued.at(-1)!;
    expect(await runAdminJob(d, first.data)).toBe('retry');
    const failed = await sysDb.webhookDelivery.findFirstOrThrow({ where: { status: 'failed' } });
    queued.length = 0;
    expect(await requeueDue(d)).toEqual({ webhooks: 0, dataRequests: 0 });
    clock.now = new Date(failed.nextAttemptAt!.getTime() + 6 * 60_000);
    const later = await withTenant(db, s.tenantId, (tx) =>
      tx.dataRequest.create({
        data: {
          tenantId: s.tenantId,
          kind: 'export',
          subjectType: 'tenant',
          subjectLabel: 'DigiSol Group',
          requestedBy: s.users.owner,
          dueAt: new Date(Date.now() + 30 * 86_400_000),
          notBefore: new Date(clock.now.getTime() - 1000),
        },
      }),
    );
    expect(await requeueDue(d)).toEqual({ webhooks: 1, dataRequests: 1 });
    expect(queued.map((j) => j.opts?.jobId)).toEqual([`wh-${failed.id}-2`, `dr-${later.id}`]);
    reply = 200;
    expect(await runAdminJob(d, queued[0]!.data)).toBe('delivered');
    clock.now = new Date();
  });

  it('writes a heartbeat that expires, with the scanner state', async () => {
    const calls: unknown[][] = [];
    const redis = { set: async (...a: unknown[]) => void calls.push(a) };
    await heartbeat(
      redis as never,
      async () => true,
      () => new Date(1_000),
    );
    await heartbeat(
      redis as never,
      async () => Promise.reject(new Error('down')),
      () => new Date(2_000),
    );
    expect(calls[0]).toEqual(['md:health:worker', JSON.stringify({ at: 1000, clamd: 'ok' }), 'EX', 120]);
    expect(JSON.parse(calls[1]![1] as string)).toEqual({ at: 2000, clamd: 'down' });
  });
});
