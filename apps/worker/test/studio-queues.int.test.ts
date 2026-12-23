/**
 * Worker side of the Creative Studio: BullMQ delivers Media Library scans (md-media) and renders (md-render) to the
 * studio jobs, and the daily maintenance task empties the trash. Storage and scanner are the in-memory fakes here;
 * the real SeaweedFS, clamd, Chromium and FFmpeg runs are in packages/studio/test.
 */
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QueueEvents, Worker } from 'bullmq';
import { createDb, withTenant, type Db } from '@md/db';
import { createTestDatabase, type TestDatabase } from '@md/db/testing';
import { seed, type SeedResult } from '@md/db/seed';
import { ContentCredentials, FakeScanner, MemoryStorage } from '@md/media';
import { createQueues, QUEUE, type MediaPayload, type Queues, type RenderPayload } from '@md/publishing';
import { quarantineKey, runMediaJob, runRenderJob, type StudioDeps } from '@md/studio';
import { redisConnection } from '../src/config.js';
import { purgeTrash } from '../src/maintenance.js';

const silent = { info() {}, warn() {}, error() {} };
const connection = redisConnection(process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/5');
const prefix = `mdtest-${randomUUID().slice(0, 8)}`;
let tdb: TestDatabase;
let db: Db;
let sysDb: Db;
let s: SeedResult;
let ws: string;
let queues: Queues;
let deps: StudioDeps;
const storage = new MemoryStorage();

async function pendingUpload(body: Buffer, mime = 'image/png') {
  const id = await withTenant(db, s.tenantId, async (tx) => {
    const a = await tx.mediaAsset.create({
      data: {
        tenantId: s.tenantId,
        workspaceId: ws,
        kind: 'image',
        mime,
        bytes: BigInt(body.length),
        storageKey: `pending/${randomUUID()}`,
        checksum: '-',
        originalName: 'x.png',
      },
    });
    await tx.mediaAsset.update({
      where: { id: a.id },
      data: { quarantineKey: quarantineKey(s.tenantId, a.id) },
    });
    return a.id;
  });
  await storage.put(quarantineKey(s.tenantId, id), body, mime);
  return id;
}

beforeAll(async () => {
  tdb = await createTestDatabase();
  sysDb = createDb({ url: tdb.systemUrl });
  s = await seed(sysDb, {});
  db = createDb({ url: tdb.appUrl });
  ws = s.workspaceIds.technology!;
  queues = createQueues(connection, prefix);
  deps = {
    db,
    storage,
    scanner: new FakeScanner(),
    log: silent,
    credentials: await ContentCredentials.development(),
    renderer: () => Promise.reject(new Error('no renderer in this test')),
    usdToXaf: 600,
    tts: { sandbox: false },
  };
});

afterAll(async () => {
  await queues?.close();
  await db?.$disconnect();
  await sysDb?.$disconnect();
  await tdb?.drop();
});

describe('studio queues', () => {
  it('scans an upload delivered through md-media', async () => {
    const png = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#3d3d7b' } })
      .png()
      .toBuffer();
    const id = await pendingUpload(png);
    const events = new QueueEvents(QUEUE.media, { connection, prefix });
    await events.waitUntilReady();
    const worker = new Worker<MediaPayload>(
      QUEUE.media,
      (job) => runMediaJob(deps, job.data.tenantId, job.data.assetId),
      { connection, prefix },
    );
    try {
      const job = await queues.media.add('scan', { tenantId: s.tenantId, assetId: id }, { jobId: id });
      expect(await job.waitUntilFinished(events, 30_000)).toBe('clean');
      const a = await withTenant(db, s.tenantId, (tx) => tx.mediaAsset.findUniqueOrThrow({ where: { id } }));
      expect(a.scanStatus).toBe('clean');
      expect(await storage.head(a.storageKey)).toBeTruthy();
    } finally {
      await worker.close();
      await events.close();
    }
  });

  it('runs an AI image render delivered through md-render and records failures without retrying', async () => {
    const events = new QueueEvents(QUEUE.render, { connection, prefix });
    await events.waitUntilReady();
    const worker = new Worker<RenderPayload>(
      QUEUE.render,
      (job) => runRenderJob(deps, job.data.tenantId, job.data.renderJobId),
      { connection, prefix },
    );
    try {
      const ok = await withTenant(db, s.tenantId, (tx) =>
        tx.renderJob.create({
          data: {
            tenantId: s.tenantId,
            workspaceId: ws,
            kind: 'ai_image',
            request: { prompt: 'Rooftop solar at dusk', provider: 'sandbox', aspect: '1:1', count: 1 },
          },
        }),
      );
      const j1 = await queues.render.add(
        'render',
        { tenantId: s.tenantId, renderJobId: ok.id },
        { jobId: ok.id },
      );
      expect(await j1.waitUntilFinished(events, 60_000)).toBe('done');
      // A design export needs Chromium; with none available the job is recorded as failed, plainly worded.
      const d = await withTenant(db, s.tenantId, async (tx) => {
        const design = await tx.design.create({
          data: {
            tenantId: s.tenantId,
            workspaceId: ws,
            name: 'x',
            formatId: 'feed-4x5',
            templateCode: 'TPL-GRP-A1-001',
            document: {
              v: 1,
              template: 'TPL-GRP-A1-001',
              format: 'feed-4x5',
              lang: 'en',
              variant: 'light',
              ab: null,
              fields: {},
              photos: {},
              overlay: {},
            },
          },
        });
        return tx.renderJob.create({
          data: {
            tenantId: s.tenantId,
            workspaceId: ws,
            kind: 'design',
            designId: design.id,
            request: {
              formats: ['feed-4x5'],
              langs: ['en'],
              presets: ['lite'],
              targetMb: null,
              campaign: 'C',
              pack: false,
            },
          },
        });
      });
      // Placeholder photo: blocked by Brand Check before any rendering.
      const j2 = await queues.render.add(
        'render',
        { tenantId: s.tenantId, renderJobId: d.id },
        { jobId: d.id },
      );
      expect(await j2.waitUntilFinished(events, 60_000)).toBe('blocked');
      const bad = await withTenant(db, s.tenantId, (tx) =>
        tx.renderJob.create({
          data: {
            tenantId: s.tenantId,
            workspaceId: ws,
            kind: 'ai_image',
            request: { prompt: 'x', provider: 'mystery' },
          },
        }),
      );
      const j3 = await queues.render.add(
        'render',
        { tenantId: s.tenantId, renderJobId: bad.id },
        { jobId: bad.id },
      );
      expect(await j3.waitUntilFinished(events, 60_000)).toBe('failed');
      const row = await withTenant(db, s.tenantId, (tx) =>
        tx.renderJob.findUniqueOrThrow({ where: { id: bad.id } }),
      );
      expect(row.status).toBe('failed');
      expect(JSON.stringify(row.error)).not.toMatch(/mystery|stack|ZodError|\/home\//);
      expect((row.error as { code: string }).code).toBe('render_failed');
    } finally {
      await worker.close();
      await events.close();
    }
  });

  it('empties the trash after 30 days and clears refused uploads after a day', async () => {
    const mk = async (data: object) =>
      withTenant(db, s.tenantId, async (tx) => {
        const key = `media/${s.tenantId}/${ws}/${randomUUID()}.png`;
        await storage.put(key, Buffer.from('x'), 'image/png');
        return (
          await tx.mediaAsset.create({
            data: {
              tenantId: s.tenantId,
              workspaceId: ws,
              kind: 'image',
              mime: 'image/png',
              bytes: 1n,
              storageKey: key,
              checksum: '-',
              scanStatus: 'clean',
              ...data,
            },
          })
        ).id;
      });
    const day = 86_400_000;
    const old = await mk({ deletedAt: new Date(Date.now() - 31 * day) });
    const recent = await mk({ deletedAt: new Date(Date.now() - 5 * day) });
    const infected = await mk({ scanStatus: 'infected', createdAt: new Date(Date.now() - 2 * day) });
    const live = await mk({});
    const oldKey = (
      await withTenant(db, s.tenantId, (tx) => tx.mediaAsset.findUniqueOrThrow({ where: { id: old } }))
    ).storageKey;
    const r = await purgeTrash({ db, sysDb, log: silent, storage }, 30);
    expect(r.purged).toBe(2);
    const left = await withTenant(db, s.tenantId, (tx) =>
      tx.mediaAsset.findMany({ where: { id: { in: [old, recent, infected, live] } } }),
    );
    expect(left.map((a) => a.id).sort()).toEqual([recent, live].sort());
    expect(await storage.head(oldKey)).toBeNull();
    expect((await purgeTrash({ db, sysDb, log: silent, storage }, 30)).purged).toBe(0);
  });
});
