/**
 * Worker against Postgres (RLS) and Redis: BullMQ delivers a publish trigger to the real executor, the reconciler
 * recovers a job left running by a crashed worker, tokens are refreshed, health is checked, and a Meta
 * "permission removed" webhook flags the channel. Platforms are the in-process sandbox.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QueueEvents, Worker } from 'bullmq';
import { connector } from '@md/connectors';
import { MemoryMedia } from '@md/connectors/testing';
import { KeyRing } from '@md/core/crypto';
import { createDb, withTenant, type Db } from '@md/db';
import { createTestDatabase, type TestDatabase } from '@md/db/testing';
import { seed, type SeedResult } from '@md/db/seed';
import {
  createQueues,
  MemoryMailer,
  platformApps,
  QUEUE,
  runPublishJob,
  storeChannelAuth,
  triggerPublish,
  type PublishPayload,
  type Queues,
} from '@md/publishing';
import { redisConnection } from '../src/config.js';
import { healthChecks, reconcile, refreshTokens, type MaintenanceDeps } from '../src/maintenance.js';
import { processWebhook } from '../src/webhooks.js';

const silent = { info() {}, warn() {}, error() {} };
let tdb: TestDatabase;
let db: Db;
let sysDb: Db;
let s: SeedResult;
let queues: Queues;
let deps: MaintenanceDeps;
const keys = new KeyRing(randomBytes(32).toString('base64'));
const apps = platformApps({ NODE_ENV: 'test' }, 'sandbox', 'http://localhost:4000');
const media = new MemoryMedia();
const connection = redisConnection(process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/5');
const prefix = `mdtest-${randomUUID().slice(0, 8)}`;
let channelId: string;
let externalId: string;

async function newJob(
  body: string,
  extra: { status?: string; lockedMinutesAgo?: number } = {},
): Promise<{ jobId: string; versionId: string }> {
  return withTenant(db, s.tenantId, async (tx) => {
    const ws = s.workspaceIds.technology!;
    const p = await tx.masterPost.create({
      data: { tenantId: s.tenantId, workspaceId: ws, body, status: 'queued' },
    });
    const v = await tx.postVersion.create({
      data: {
        tenantId: s.tenantId,
        masterPostId: p.id,
        channelId,
        platform: 'x',
        body,
        status: 'queued',
        options: { format: 'text', settings: {} },
      },
    });
    const locked = extra.lockedMinutesAgo ? new Date(Date.now() - extra.lockedMinutesAgo * 60_000) : null;
    const j = await tx.publishJob.create({
      data: {
        tenantId: s.tenantId,
        postVersionId: v.id,
        idempotencyKey: randomUUID(),
        nextRunAt: new Date(),
        status: (extra.status ?? 'pending') as never,
        lockedAt: locked,
        attempt: extra.status === 'running' ? 1 : 0,
        firstAttemptAt: locked,
      },
    });
    return { jobId: j.id, versionId: v.id };
  });
}

beforeAll(async () => {
  tdb = await createTestDatabase();
  sysDb = createDb({ url: tdb.systemUrl });
  s = await seed(sysDb, { SEED_PASSWORD: 'Seeded-Demo-Pass-2026' });
  db = createDb({ url: tdb.appUrl });
  queues = createQueues(connection, prefix);
  deps = { db, sysDb, keys, apps, media, queues, log: silent };
  const [acc] = await connector('x').exchangeCode('sandbox-code', 'verifier', apps.context('x', media));
  externalId = acc!.auth.externalAccountId;
  channelId = await withTenant(db, s.tenantId, async (tx) => {
    const ch = await tx.channel.create({
      data: {
        tenantId: s.tenantId,
        workspaceId: s.workspaceIds.technology!,
        platform: 'x',
        externalAccountId: externalId,
        name: acc!.name,
        health: 'connected',
        tokenExpiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    await storeChannelAuth(tx, keys, s.tenantId, ch.id, acc!.auth);
    return ch.id;
  });
}, 180_000);

afterAll(async () => {
  await queues?.close();
  await db?.$disconnect();
  await sysDb?.$disconnect();
  await tdb?.drop();
});

describe('worker', () => {
  it('delivers a publish trigger through BullMQ to the executor', async () => {
    const { jobId, versionId } = await newJob('Hello from the worker test');
    const events = new QueueEvents(QUEUE.publish, { connection, prefix });
    await events.waitUntilReady();
    const worker = new Worker<PublishPayload>(
      QUEUE.publish,
      (job) =>
        runPublishJob(
          { db, keys, apps, media, mediaBaseUrl: 'https://media.example.test/', queues, log: silent },
          job.data,
        ),
      { connection, prefix },
    );
    try {
      await triggerPublish(queues, { tenantId: s.tenantId, publishJobId: jobId }, new Date());
      // the same trigger is never queued twice
      await triggerPublish(queues, { tenantId: s.tenantId, publishJobId: jobId }, new Date(0), new Date(0));
      const job = await queues.publish.getJob(`${jobId}-0`);
      const first = (await queues.publish.getJobs(['waiting', 'active', 'completed', 'delayed'])).find(
        (j) => j.id !== `${jobId}-0`,
      )!;
      const result = await first.waitUntilFinished(events, 30_000);
      expect(result).toBe('published');
      if (job) await job.waitUntilFinished(events, 30_000);
      const v = await withTenant(db, s.tenantId, (tx) =>
        tx.postVersion.findUniqueOrThrow({ where: { id: versionId } }),
      );
      expect(v.status).toBe('published');
      expect(v.externalId).toBeTruthy();
      expect(Number(v.costUsd)).toBeGreaterThan(0); // X pay-per-use cost recorded
    } finally {
      await worker.close();
      await events.close();
    }
  });

  it('releases a job a crashed worker left running and re-triggers it once', async () => {
    const { jobId } = await newJob('Crash drill', { status: 'running', lockedMinutesAgo: 20 });
    const before = await queues.publish.count();
    const r = await reconcile(deps);
    expect(r.released).toBe(1);
    expect(await queues.publish.count()).toBe(before + 1);
    const row = await withTenant(db, s.tenantId, (tx) =>
      tx.publishJob.findUniqueOrThrow({ where: { id: jobId } }),
    );
    expect(row.status).toBe('failed_retryable');
    expect((row.lastError as { ambiguous: boolean }).ambiguous).toBe(true);
    expect((await reconcile(deps)).released).toBe(0);
  });

  it('refreshes a token that expires within 7 days', async () => {
    const r = await refreshTokens(deps);
    expect(r).toEqual({ refreshed: 1, flagged: 0 });
    const ch = await withTenant(db, s.tenantId, (tx) =>
      tx.channel.findUniqueOrThrow({ where: { id: channelId } }),
    );
    expect(ch.tokenExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 60_000);
  });

  it('checks channel health', async () => {
    await sysDb.$executeRaw`UPDATE channels SET last_health_at = NULL`;
    expect(await healthChecks(deps)).toBe(1);
    const ch = await withTenant(db, s.tenantId, (tx) =>
      tx.channel.findUniqueOrThrow({ where: { id: channelId } }),
    );
    expect(ch.health).toBe('connected');
  });

  it('flags a channel whose permission was removed on the platform, once', async () => {
    const rows = await sysDb.$queryRaw<{ id: string }[]>`
      INSERT INTO webhooks_in (provider, event_id, signature_valid, payload)
      VALUES ('meta', 'evt-1', true, ${JSON.stringify({ object: 'page', entry: [{ id: externalId, changes: [{ field: 'permissions' }] }] })}::jsonb)
      RETURNING id`;
    const notify = {
      db,
      log: silent,
      mailer: new MemoryMailer(),
      now: () => new Date(),
      publicWebUrl: 'http://localhost:3000',
    };
    expect(await processWebhook({ sysDb, db, notify }, rows[0]!.id)).toBe('permissions_revoked');
    expect(await processWebhook({ sysDb, db, notify }, rows[0]!.id)).toBe('skipped');
    const notices = await withTenant(db, s.tenantId, (tx) =>
      tx.notification.findMany({ where: { event: 'channel.disconnected', link: { contains: channelId } } }),
    );
    expect(new Set(notices.map((n) => n.title)).size).toBe(1);
    expect(notify.mailer.outbox.length).toBeGreaterThan(0);
    const ch = await withTenant(db, s.tenantId, (tx) =>
      tx.channel.findUniqueOrThrow({ where: { id: channelId } }),
    );
    expect(ch.health).toBe('permission_missing');
  });

  it('warns who can reconnect a channel that cannot be renewed, once per stage', async () => {
    const [acc] = await connector('facebook').exchangeCode(
      'sandbox-code',
      'verifier',
      apps.context('facebook', media),
    );
    const id = await withTenant(db, s.tenantId, async (tx) => {
      const ch = await tx.channel.create({
        data: {
          tenantId: s.tenantId,
          workspaceId: s.workspaceIds.technology!,
          platform: 'facebook',
          externalAccountId: acc!.auth.externalAccountId,
          name: 'Expiring Page',
          tokenExpiresAt: new Date(Date.now() + 3 * 86_400_000),
        },
      });
      await storeChannelAuth(tx, keys, s.tenantId, ch.id, acc!.auth);
      return ch.id;
    });
    const mailer = new MemoryMailer();
    const d: MaintenanceDeps = {
      ...deps,
      notify: { db, log: silent, mailer, now: () => new Date(), publicWebUrl: 'http://localhost:3000' },
    };
    const titles = () =>
      withTenant(db, s.tenantId, async (tx) =>
        [
          ...new Set(
            (await tx.notification.findMany({ where: { link: { contains: id } } })).map((n) => n.title),
          ),
        ].sort(),
      );
    await refreshTokens(d);
    await refreshTokens(d); // the hourly run does not repeat the notice
    expect(await titles()).toEqual(['"Expiring Page" disconnects within a week']);
    const ch = await withTenant(db, s.tenantId, (tx) => tx.channel.findUniqueOrThrow({ where: { id } }));
    expect(ch.health).toBe('expiring');
    const sent = mailer.outbox.length;
    expect(sent).toBeGreaterThan(0);
    await sysDb.$executeRaw`UPDATE channels SET token_expires_at = now() + interval '12 hours' WHERE id = ${id}::uuid`;
    await refreshTokens(d);
    expect(await titles()).toEqual([
      '"Expiring Page" disconnects within a day',
      '"Expiring Page" disconnects within a week',
    ]);
    expect(mailer.outbox.length).toBeGreaterThan(sent);
  });
});
