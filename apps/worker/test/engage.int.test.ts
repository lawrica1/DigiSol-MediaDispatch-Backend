/**
 * 3.4 worker jobs against Postgres (RLS) and Redis with the in-process platform sandbox: inbox sync and replies,
 * insights, report files, scheduled reports, recurring posts, approval reminders, SLA alerts, sandbox boost pacing
 * and the email digest. Storage, PDF rendering and email are in-memory fakes.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import { connector } from '@md/connectors';
import { MemoryMedia } from '@md/connectors/testing';
import { KeyRing } from '@md/core/crypto';
import { createDb, withTenant, type Db } from '@md/db';
import { createTestDatabase, type TestDatabase } from '@md/db/testing';
import { seed, type SeedResult } from '@md/db/seed';
import {
  createQueues,
  platformApps,
  storeChannelAuth,
  type EngagePayload,
  type MailMessage,
  type Queues,
} from '@md/publishing';
import { redisConnection } from '../src/config.js';
import { processWebhook } from '../src/webhooks.js';
import {
  fileItems,
  paceBoost,
  plainError,
  reportCsvZip,
  runReply,
  runReportJob,
  sendDigest,
  syncInbox,
  syncInsights,
  type ReportDeps,
} from '../src/engage.js';
import {
  approvalReminders,
  boostPacer,
  engageSync,
  inboxSla,
  notificationDigest,
  recurringPosts,
  scheduledReports,
  type ScanDeps,
} from '../src/engage-scan.js';

const silent = { info() {}, warn() {}, error() {} };
let tdb: TestDatabase;
let db: Db;
let sysDb: Db;
let s: SeedResult;
let queues: Queues;
let d: ReportDeps;
let scan: ScanDeps;
let ws: string;
let fbChannel: string;
let bareChannel: string;
let postVersionId: string;
const keys = new KeyRing(randomBytes(32).toString('base64'));
const apps = platformApps({ NODE_ENV: 'test' }, 'sandbox', 'http://localhost:4000');
const media = new MemoryMedia();
const connection = redisConnection(process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/5');
const prefix = `mdtest-${randomUUID().slice(0, 8)}`;
const mails: MailMessage[] = [];
const files = new Map<string, { body: Buffer; type: string }>();
const queued: { name: string; data: EngagePayload; opts?: { jobId?: string } }[] = [];
const onceKeys = new Set<string>();
let clock = new Date();

const notes = (userId: string, event: string) =>
  withTenant(db, s.tenantId, (tx) => tx.notification.count({ where: { userId, event } }));

beforeAll(async () => {
  tdb = await createTestDatabase();
  sysDb = createDb({ url: tdb.systemUrl });
  s = await seed(sysDb, { SEED_PASSWORD: 'Seeded-Demo-Pass-2026' });
  db = createDb({ url: tdb.appUrl });
  queues = createQueues(connection, prefix);
  ws = s.workspaceIds.technology!;
  const now = () => clock;
  d = {
    db,
    keys,
    apps,
    media,
    queues,
    log: silent,
    now,
    notify: {
      db,
      log: silent,
      mailer: { send: async (m) => void mails.push(m) },
      now,
      publicWebUrl: 'https://app.example.test',
      mailDelivers: true,
    },
    storage: {
      put: async (key, body, type) => void files.set(key, { body, type }),
      presignGet: async (key) => `https://files.example.test/${key}?sig=test`,
    },
    pdf: async (html) => Buffer.from(`%PDF-1.7\n${html.length}`),
  };
  scan = {
    ...d,
    sysDb,
    engageQueue: {
      add: async (name: string, data: EngagePayload, opts?: { jobId?: string }) =>
        void queued.push({ name, data, ...(opts ? { opts } : {}) }),
    } as never,
    once: {
      set: (async (k: string) => (onceKeys.has(k) ? null : (onceKeys.add(k), 'OK'))) as never,
    },
  };
  const [acc] = await connector('facebook').exchangeCode(
    'sandbox-code',
    'verifier',
    apps.context('facebook', media),
  );
  ({ fbChannel, bareChannel, postVersionId } = await withTenant(db, s.tenantId, async (tx) => {
    const ch = await tx.channel.create({
      data: {
        tenantId: s.tenantId,
        workspaceId: ws,
        platform: 'facebook',
        externalAccountId: acc!.auth.externalAccountId,
        name: acc!.name,
        health: 'connected',
      },
    });
    await storeChannelAuth(tx, keys, s.tenantId, ch.id, acc!.auth);
    const bare = await tx.channel.create({
      data: {
        tenantId: s.tenantId,
        workspaceId: ws,
        platform: 'instagram',
        externalAccountId: 'ig-no-token',
        name: 'No token',
      },
    });
    const p = await tx.masterPost.create({
      data: { tenantId: s.tenantId, workspaceId: ws, body: 'Family pack now in Buea', status: 'published' },
    });
    const v = await tx.postVersion.create({
      data: {
        tenantId: s.tenantId,
        masterPostId: p.id,
        channelId: ch.id,
        platform: 'facebook',
        body: 'Family pack now in Buea',
        status: 'published',
        externalId: 'pg-mboa-1_42',
        publishedAt: new Date(Date.now() - 2 * 86_400_000),
      },
    });
    return { fbChannel: ch.id, bareChannel: bare.id, postVersionId: v.id };
  }));
}, 180_000);

afterAll(async () => {
  await queues?.close();
  await db?.$disconnect();
  await sysDb?.$disconnect();
  await tdb?.drop();
});

describe('engagement worker', () => {
  it('plans syncs only for channels with a stored token', async () => {
    const r = await engageSync(scan);
    const forFb = queued.filter((q) => 'channelId' in q.data && q.data.channelId === fbChannel);
    expect(forFb.map((q) => q.name).sort()).toEqual(['sync-inbox', 'sync-insights']);
    expect(queued.some((q) => 'channelId' in q.data && q.data.channelId === bareChannel)).toBe(false);
    expect(r.inbox).toBeGreaterThanOrEqual(1);
    // same slot: the same job ids, so BullMQ keeps one copy
    const before = forFb.map((q) => q.opts?.jobId);
    queued.length = 0;
    await engageSync(scan);
    expect(
      queued.filter((q) => 'channelId' in q.data && q.data.channelId === fbChannel).map((q) => q.opts?.jobId),
    ).toEqual(before);
  });

  it('files comments and messages into threads once, with SLA and messaging window', async () => {
    const added = await syncInbox(d, s.tenantId, fbChannel);
    expect(added).toBeGreaterThanOrEqual(4);
    const again = await syncInbox(d, s.tenantId, fbChannel);
    expect(again).toBe(0);
    const threads = await withTenant(db, s.tenantId, (tx) =>
      tx.inboxThread.findMany({ where: { channelId: fbChannel }, include: { messages: true } }),
    );
    const dm = threads.find((t) => t.kind === 'direct_message')!;
    expect(dm.windowExpiresAt).not.toBeNull();
    expect(dm.slaDueAt).not.toBeNull();
    expect(dm.messages.every((m) => m.authorExternalId === 'cust-amina')).toBe(true);
    const scam = threads.find((t) => t.messages.some((m) => m.body.includes('scam')))!;
    expect(scam.priority).not.toBe('normal');
    const ch = await withTenant(db, s.tenantId, (tx) =>
      tx.channel.findUniqueOrThrow({ where: { id: fbChannel } }),
    );
    expect((ch.inboxSync as { lastSyncAt?: string }).lastSyncAt).toBeTruthy();
  });

  it('sends a queued reply and records the platform id', async () => {
    const dm = await withTenant(db, s.tenantId, (tx) =>
      tx.inboxThread.findFirstOrThrow({ where: { channelId: fbChannel, kind: 'direct_message' } }),
    );
    const m = await withTenant(db, s.tenantId, (tx) =>
      tx.inboxMessage.create({
        data: {
          tenantId: s.tenantId,
          threadId: dm.id,
          direction: 'outbound',
          body: 'Oui, nous livrons à Buea samedi.',
          sentById: s.users.community!,
          sentAt: new Date(),
          status: 'queued',
        },
      }),
    );
    expect(await runReply(d, s.tenantId, m.id)).toBe('sent');
    const after = await withTenant(db, s.tenantId, (tx) =>
      tx.inboxMessage.findUniqueOrThrow({ where: { id: m.id } }),
    );
    expect(after.status).toBe('sent');
    expect(after.externalId).toMatch(/^mid\./);
    // a second delivery of the same job does nothing
    expect(await runReply(d, s.tenantId, m.id)).toBe('skipped');
  });

  it('fails a reply on a channel without a connection, in plain words, and tells the sender', async () => {
    const m = await withTenant(db, s.tenantId, async (tx) => {
      const t = await tx.inboxThread.create({
        data: {
          tenantId: s.tenantId,
          workspaceId: ws,
          channelId: bareChannel,
          kind: 'comment',
          externalThreadId: 'c-1',
        },
      });
      await tx.inboxMessage.create({
        data: {
          tenantId: s.tenantId,
          threadId: t.id,
          direction: 'inbound',
          externalId: 'c-1',
          body: 'Price?',
          sentAt: new Date(),
        },
      });
      return tx.inboxMessage.create({
        data: {
          tenantId: s.tenantId,
          threadId: t.id,
          direction: 'outbound',
          body: '5,000 XAF',
          sentById: s.users.community!,
          sentAt: new Date(),
          status: 'queued',
        },
      });
    });
    expect(await runReply(d, s.tenantId, m.id)).toBe('failed');
    const after = await withTenant(db, s.tenantId, (tx) =>
      tx.inboxMessage.findUniqueOrThrow({ where: { id: m.id } }),
    );
    const err = after.error as { message: string };
    expect(err.message).toMatch(/connect/i);
    expect(JSON.stringify(after.error)).not.toMatch(/token|secret/i);
    expect(await notes(s.users.community!, 'inbox.reply_failed')).toBe(1);
  });

  it('stores account metrics day by day and one snapshot per post per day', async () => {
    const n = await syncInsights(d, s.tenantId, fbChannel);
    expect(n).toBeGreaterThan(0);
    const count = () =>
      withTenant(db, s.tenantId, (tx) => tx.metric.count({ where: { channelId: fbChannel } }));
    const first = await count();
    await syncInsights(d, s.tenantId, fbChannel);
    expect(await count()).toBe(first);
    const postRows = await withTenant(db, s.tenantId, (tx) => tx.metric.count({ where: { postVersionId } }));
    expect(postRows).toBeGreaterThan(0);
  });

  it('files the newest of several inbox items per thread and ignores repeats', async () => {
    const t0 = new Date(Date.now() - 3_600_000);
    const items = [
      {
        kind: 'comment' as const,
        threadId: 'th-x',
        externalId: 'e1',
        authorName: 'A',
        text: 'hi',
        sentAt: t0,
        fromBusiness: false,
      },
      {
        kind: 'comment' as const,
        threadId: 'th-x',
        externalId: 'e2',
        authorName: 'Shop',
        text: 'hello',
        sentAt: new Date(t0.getTime() + 60_000),
        fromBusiness: true,
      },
    ];
    expect(await fileItems(d, s.tenantId, { id: fbChannel, workspaceId: ws }, items, new Date())).toBe(2);
    expect(await fileItems(d, s.tenantId, { id: fbChannel, workspaceId: ws }, items, new Date())).toBe(0);
  });

  it('builds report files in each format and tells the person who asked', async () => {
    const def = {
      sections: ['overview', 'by_platform', 'top_posts', 'by_campaign'],
      period: { preset: 'last_28' },
    };
    for (const format of ['pdf', 'xlsx', 'csv'] as const) {
      const run = await withTenant(db, s.tenantId, (tx) =>
        tx.reportRun.create({
          data: {
            tenantId: s.tenantId,
            workspaceId: ws,
            format,
            createdBy: s.users.analyst!,
            definition: def,
            name: 'Monthly results',
            locale: 'fr',
          },
        }),
      );
      expect(await runReportJob(d, s.tenantId, run.id)).toBe('done');
      const r = await withTenant(db, s.tenantId, (tx) =>
        tx.reportRun.findUniqueOrThrow({ where: { id: run.id } }),
      );
      expect(r.storageKey).toBe(`reports/${s.tenantId}/${run.id}.${format === 'csv' ? 'zip' : format}`);
      const f = files.get(r.storageKey!)!;
      expect(r.sizeBytes).toBe(f.body.length);
      if (format === 'pdf') expect(f.body.subarray(0, 5).toString()).toBe('%PDF-');
      if (format === 'xlsx') expect(f.body.subarray(0, 2).toString()).toBe('PK');
      if (format === 'csv') {
        const z = unzipSync(new Uint8Array(f.body));
        expect(Object.keys(z)).toContain('summary.csv');
        expect(strFromU8(z['summary.csv']!)).toMatch(/Indicateur/);
      }
    }
    expect(await notes(s.users.analyst!, 'report.ready')).toBe(3);
  });

  it('marks a report without a definition as failed with a plain message', async () => {
    const run = await withTenant(db, s.tenantId, (tx) =>
      tx.reportRun.create({ data: { tenantId: s.tenantId, workspaceId: ws, format: 'pdf' } }),
    );
    expect(await runReportJob(d, s.tenantId, run.id)).toBe('failed');
    const r = await withTenant(db, s.tenantId, (tx) =>
      tx.reportRun.findUniqueOrThrow({ where: { id: run.id } }),
    );
    expect((r.error as { message: string }).message).toMatch(/could not be built/);
  });

  it('queues due scheduled reports, moves their next time on, and emails recipients a link', async () => {
    const rep = await withTenant(db, s.tenantId, (tx) =>
      tx.report.create({
        data: {
          tenantId: s.tenantId,
          workspaceId: ws,
          name: 'Weekly pulse',
          format: 'xlsx',
          recipients: ['cvo@demo.example.com'],
          scheduleCron: 'weekly',
          nextRunAt: new Date(Date.now() - 60_000),
          createdBy: s.users.manager!,
          definition: {
            sections: ['overview'],
            period: { preset: 'last_7' },
            schedule: { freq: 'weekly', interval: 1, weekdays: [1], time: '08:00', start: '2026-01-01' },
          },
        },
      }),
    );
    queued.length = 0;
    expect(await scheduledReports(scan)).toBe(1);
    const job = queued.find((q) => q.name === 'report')!;
    const after = await withTenant(db, s.tenantId, (tx) =>
      tx.report.findUniqueOrThrow({ where: { id: rep.id } }),
    );
    expect(after.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    expect(await scheduledReports(scan)).toBe(0);
    mails.length = 0;
    expect(await runReportJob(d, s.tenantId, (job.data as { reportRunId: string }).reportRunId)).toBe('done');
    expect(mails.map((m) => m.to)).toContain('cvo@demo.example.com');
    expect(mails.find((m) => m.to === 'cvo@demo.example.com')!.text).toMatch(/valid for 7 days/);
  });

  it('makes the next copy of a recurring post and schedules it', async () => {
    const src = await withTenant(db, s.tenantId, async (tx) => {
      const p = await tx.masterPost.create({
        data: {
          tenantId: s.tenantId,
          workspaceId: ws,
          body: 'Ndolé Friday is here',
          status: 'published',
          createdBy: s.users.creator!,
        },
      });
      await tx.postVersion.create({
        data: {
          tenantId: s.tenantId,
          masterPostId: p.id,
          channelId: fbChannel,
          platform: 'facebook',
          body: 'Ndolé Friday is here',
          options: { format: 'text', settings: {} },
        },
      });
      return tx.recurringPost.create({
        data: {
          tenantId: s.tenantId,
          workspaceId: ws,
          masterPostId: p.id,
          rule: { freq: 'weekly', interval: 1, weekdays: [5], time: '11:00', start: '2026-01-01' },
          nextRunAt: new Date(Date.now() + 5 * 60_000),
          createdBy: s.users.creator!,
        },
      });
    });
    expect(await recurringPosts(scan)).toBe(1);
    const r = await withTenant(db, s.tenantId, (tx) =>
      tx.recurringPost.findUniqueOrThrow({ where: { id: src.id } }),
    );
    expect(r.runs).toBe(1);
    expect(r.nextRunAt!.getTime()).toBeGreaterThan(Date.now() + 86_400_000);
    const copies = await withTenant(db, s.tenantId, (tx) =>
      tx.postEvent.findMany({
        where: { type: 'scheduled', data: { path: ['recurringId'], equals: src.id } },
      }),
    );
    expect(copies).toHaveLength(1);
    const jobs = await withTenant(db, s.tenantId, (tx) =>
      tx.publishJob.count({ where: { postVersion: { masterPostId: copies[0]!.masterPostId } } }),
    );
    expect(jobs).toBe(1);
    expect(await recurringPosts(scan)).toBe(0);
  });

  it('leaves a recurring copy as a draft when an approval workflow applies and the original is not approved', async () => {
    const rec = await withTenant(db, s.tenantId, async (tx) => {
      const other = s.workspaceIds.cybersecurity!;
      await tx.approvalWorkflow.create({
        data: {
          tenantId: s.tenantId,
          workspaceId: other,
          name: 'All posts',
          steps: [{ role: 'marketing_manager' }],
          appliesTo: { scope: 'all' },
          active: true,
        },
      });
      const ch = await tx.channel.create({
        data: {
          tenantId: s.tenantId,
          workspaceId: other,
          platform: 'facebook',
          externalAccountId: 'pg-cyb',
          name: 'Cyber',
        },
      });
      const p = await tx.masterPost.create({
        data: {
          tenantId: s.tenantId,
          workspaceId: other,
          body: 'Patch Tuesday tips',
          createdBy: s.users.creator!,
        },
      });
      await tx.postVersion.create({
        data: {
          tenantId: s.tenantId,
          masterPostId: p.id,
          channelId: ch.id,
          platform: 'facebook',
          body: 'Patch Tuesday tips',
        },
      });
      return tx.recurringPost.create({
        data: {
          tenantId: s.tenantId,
          workspaceId: other,
          masterPostId: p.id,
          rule: { freq: 'daily', interval: 1, time: '09:00', start: '2026-01-01' },
          nextRunAt: new Date(Date.now() - 60_000),
          createdBy: s.users.creator!,
        },
      });
    });
    const before = await notes(s.users.creator!, 'approval.requested');
    await recurringPosts(scan);
    const ev = await withTenant(db, s.tenantId, (tx) =>
      tx.postEvent.findFirstOrThrow({ where: { data: { path: ['recurringId'], equals: rec.id } } }),
    );
    expect(ev.toStatus).toBe('draft');
    expect(await notes(s.users.creator!, 'approval.requested')).toBe(before + 1);
  });

  it('reminds approvers of an overdue approval once a day', async () => {
    await withTenant(db, s.tenantId, async (tx) => {
      const p = await tx.masterPost.create({
        data: { tenantId: s.tenantId, workspaceId: ws, body: 'Waiting', status: 'in_review' },
      });
      await tx.approval.create({
        data: {
          tenantId: s.tenantId,
          masterPostId: p.id,
          workspaceId: ws,
          postRevision: 1,
          dueAt: new Date(Date.now() - 3_600_000),
          steps: { create: [{ tenantId: s.tenantId, position: 0, approverRole: 'marketing_manager' }] },
        },
      });
    });
    expect(await approvalReminders(scan)).toBe(1);
    expect(await notes(s.users.manager!, 'approval.overdue')).toBeGreaterThanOrEqual(1);
    expect(await approvalReminders(scan)).toBe(0);
  });

  it('announces an SLA breach once', async () => {
    await withTenant(db, s.tenantId, (tx) =>
      tx.inboxThread.create({
        data: {
          tenantId: s.tenantId,
          workspaceId: ws,
          channelId: fbChannel,
          kind: 'comment',
          externalThreadId: 'late-1',
          subject: 'Where is my order?',
          slaDueAt: new Date(Date.now() - 600_000),
          assigneeId: s.users.community!,
        },
      }),
    );
    const before = await notes(s.users.community!, 'inbox.sla_breach');
    expect(await inboxSla(scan)).toBeGreaterThanOrEqual(1);
    const after = await notes(s.users.community!, 'inbox.sla_breach');
    expect(after).toBeGreaterThan(before);
    expect(await inboxSla(scan)).toBe(0);
    expect(await notes(s.users.community!, 'inbox.sla_breach')).toBe(after);
  });

  it('paces a sandbox boost to completion and stops any boost that would spend real money', async () => {
    const start = new Date(Date.now() - 3_600_000);
    const end = new Date(Date.now() + 3 * 3_600_000);
    const mk = (sandbox: boolean) =>
      withTenant(db, s.tenantId, (tx) =>
        tx.adBoost.create({
          data: {
            tenantId: s.tenantId,
            workspaceId: ws,
            postVersionId,
            channelId: fbChannel,
            objective: 'awareness',
            budgetMinor: 40_000n,
            startAt: start,
            endAt: end,
            status: 'approved',
            requestedBy: s.users.creator!,
            requestedAt: start,
            approvedBy: s.users.manager!,
            approvedAt: start,
            external: { sandbox },
          },
        }),
      );
    const sb = await mk(true);
    const live = await mk(false);
    await boostPacer(scan);
    const get = (id: string) =>
      withTenant(db, s.tenantId, (tx) => tx.adBoost.findUniqueOrThrow({ where: { id } }));
    expect((await get(sb.id)).status).toBe('running');
    const stopped = await get(live.id);
    expect(stopped.status).toBe('failed');
    expect(stopped.spendMinor).toBe(0n);
    expect(await notes(s.users.creator!, 'boost.failed')).toBe(1);
    expect(await paceBoost(d, s.tenantId, sb.id)).toBe('running');
    expect(Number((await get(sb.id)).spendMinor)).toBeGreaterThan(0);
    clock = new Date(end.getTime() + 60_000);
    try {
      expect(await paceBoost(d, s.tenantId, sb.id)).toBe('completed');
    } finally {
      clock = new Date();
    }
    const done = await get(sb.id);
    expect(done.spendMinor).toBe(40_000n);
    expect((done.results as { sandbox: boolean }).sandbox).toBe(true);
  });

  it('sends held emails in one digest when quiet hours are over', async () => {
    const email = 'analyst@demo.example.com';
    await withTenant(db, s.tenantId, async (tx) => {
      for (const title of ['Report ready', 'Post failed']) {
        const n = await tx.notification.create({
          data: {
            tenantId: s.tenantId,
            userId: s.users.analyst!,
            type: 'report',
            title,
            body: `${title} body`,
          },
        });
        await tx.notificationDelivery.create({
          data: {
            tenantId: s.tenantId,
            notificationId: n.id,
            channel: 'email',
            recipient: email,
            status: 'held',
            error: 'quiet_hours',
          },
        });
      }
    });
    mails.length = 0;
    expect(await notificationDigest(scan)).toBe(2);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.text).toMatch(/Report ready/);
    expect(mails[0]!.html).toMatch(/Post failed/);
    expect(await sendDigest(d, s.tenantId, email)).toBe(0);
  });
});

describe('WhatsApp webhook intake', () => {
  it('files an incoming WhatsApp message under the tenant that owns the number', async () => {
    const ch = await withTenant(db, s.tenantId, (tx) =>
      tx.channel.create({
        data: {
          tenantId: s.tenantId,
          workspaceId: ws,
          platform: 'whatsapp',
          externalAccountId: '100200300',
          name: 'WhatsApp Business',
        },
      }),
    );
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: '100200300' },
                contacts: [{ wa_id: '237650000001', profile: { name: 'Brenda F.' } }],
                messages: [
                  {
                    id: 'wamid.in-1',
                    from: '237650000001',
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    type: 'text',
                    text: { body: 'Is the shop open on Sunday?' },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const [row] = await sysDb.$queryRaw<{ id: string }[]>`
      INSERT INTO webhooks_in (provider, event_id, signature_valid, headers, payload)
      VALUES ('meta', ${`wa-${randomUUID()}`}, true, '{}'::jsonb, ${JSON.stringify(payload)}::jsonb) RETURNING id`;
    expect(await processWebhook({ sysDb, db }, row!.id)).toBe('inbox_filed');
    expect(await processWebhook({ sysDb, db }, row!.id)).toBe('skipped');
    const t = await withTenant(db, s.tenantId, (tx) =>
      tx.inboxThread.findFirstOrThrow({ where: { channelId: ch.id }, include: { messages: true } }),
    );
    expect(t.kind).toBe('whatsapp');
    expect(t.externalThreadId).toBe('237650000001');
    expect(t.windowExpiresAt).not.toBeNull();
    expect(t.messages[0]!.body).toBe('Is the shop open on Sunday?');
  });
});

describe('engagement helpers', () => {
  it('never leaks platform details in reply errors', () => {
    expect(plainError(new Error('access_token=abc expired')).message).not.toMatch(/abc/);
    expect(plainError(new Error('boom')).kind).toBe('internal');
  });
  it('zips one CSV per table with safe names', () => {
    const z = unzipSync(
      new Uint8Array(
        reportCsvZip({
          title: 'T',
          subtitle: '',
          workspace: 'W',
          period: { from: '2026-11-01', to: '2026-11-30' },
          generatedAt: new Date(),
          locale: 'en',
          currency: 'XAF',
          kpis: [{ label: 'Views', value: '1,000' }],
          tables: [
            { title: 'Par plateforme / réseau', columns: [{ key: 'a', label: 'A' }], rows: [{ a: '=1+1' }] },
          ],
          notes: [],
        }),
      ),
    );
    expect(Object.keys(z).sort()).toEqual(['01-par-plateforme-reseau.csv', 'summary.csv']);
    expect(strFromU8(z['01-par-plateforme-reseau.csv']!)).not.toMatch(/^=1\+1/m);
  });
});
