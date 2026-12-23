/**
 * Security, settings and admin jobs (3.6): signed webhook attempts, data exports and deletions with
 * certificates, the safety-net scans that re-queue due work if Redis lost a delayed job, and the heartbeat the
 * Super Admin health page reads. The domain logic lives in @md/admin, shared with the API.
 */
import type { Queue } from 'bullmq';
import type { Db } from '@md/db';
import type { KeyRing } from '@md/core/crypto';
import {
  deliverWebhook,
  emitWebhook,
  runDataRequest,
  type DataDeps,
  type FetchLike,
  type WebhookDeps,
  type WebhookEvent,
} from '@md/admin';
import type { AdminPayload } from '@md/publishing';

export interface AdminDeps {
  db: Db;
  sysDb: Db;
  keys: KeyRing;
  fetch: FetchLike;
  adminQueue: Pick<Queue<AdminPayload>, 'add'>;
  storage: DataDeps['storage'];
  pdf: (html: string) => Promise<Buffer>;
  log: {
    info(o: object, m: string): void;
    warn(o: object, m: string): void;
    error(o: object, m: string): void;
  };
  now: () => Date;
  audit: DataDeps['audit'];
}

export const enqueueWebhook =
  (d: Pick<AdminDeps, 'adminQueue'>) =>
  async (tenantId: string, deliveryId: string, delayMs: number, attempt: number) => {
    await d.adminQueue.add(
      'webhook',
      { task: 'webhook', tenantId, deliveryId },
      { jobId: `wh-${deliveryId}-${attempt}`, delay: delayMs },
    );
  };

const webhookDeps = (d: AdminDeps): WebhookDeps => ({
  db: d.db,
  keys: d.keys,
  fetch: d.fetch,
  now: d.now,
  enqueue: enqueueWebhook(d),
  log: d.log,
});

/** Sends an event from a worker job; a webhook problem never fails the job that caused it. */
export async function emitFromWorker(
  d: Pick<AdminDeps, 'db' | 'now' | 'adminQueue' | 'log'>,
  tenantId: string,
  type: WebhookEvent,
  data: Record<string, unknown>,
) {
  try {
    await emitWebhook({ db: d.db, now: d.now, enqueue: enqueueWebhook(d) }, tenantId, type, data);
  } catch (err) {
    d.log.error({ err, type }, 'webhook emit failed');
  }
}

const dataDeps = (d: AdminDeps): DataDeps => ({
  db: d.db,
  sysDb: d.sysDb,
  storage: d.storage,
  pdf: d.pdf,
  now: d.now,
  log: d.log,
  audit: d.audit,
  onDone: async (tenantId, requestId) => {
    const r = await d.sysDb.dataRequest.findUnique({
      where: { id: requestId },
      select: { kind: true, subjectType: true, status: true, certificateSha256: true },
    });
    // An organisation's own endpoints are gone once it is deleted, so that one request sends nothing.
    if (r && !(r.kind === 'deletion' && r.subjectType === 'tenant'))
      await emitFromWorker(d, tenantId, 'data_request.completed', {
        requestId,
        kind: r.kind,
        subjectType: r.subjectType,
        status: r.status,
        certificateSha256: r.certificateSha256,
      });
  },
});

export async function runAdminJob(d: AdminDeps, p: AdminPayload) {
  switch (p.task) {
    case 'webhook':
      return deliverWebhook(webhookDeps(d), p.tenantId, p.deliveryId);
    case 'data-request':
      return runDataRequest(dataDeps(d), p.tenantId, p.requestId);
  }
}

/**
 * Safety net, every 10 minutes: re-queues webhook retries more than 5 minutes overdue and data requests whose
 * time has come. Job ids make a re-queue of work that is already waiting a no-op. Cross-organisation scan
 * through md_system (registered in SYSTEM-ROLE-USES.md); each job then runs under its organisation's RLS.
 */
export async function requeueDue(d: Pick<AdminDeps, 'sysDb' | 'adminQueue' | 'now' | 'log'>) {
  const now = d.now();
  const overdue = await d.sysDb.webhookDelivery.findMany({
    where: { status: 'failed', nextAttemptAt: { lt: new Date(now.getTime() - 5 * 60_000) } },
    select: { id: true, tenantId: true, attempts: true },
    take: 500,
  });
  for (const w of overdue) await enqueueWebhook(d)(w.tenantId, w.id, 0, w.attempts + 1);
  const due = await d.sysDb.dataRequest.findMany({
    where: {
      status: { in: ['pending', 'cooling_off'] },
      OR: [{ notBefore: null }, { notBefore: { lte: now } }],
    },
    select: { id: true, tenantId: true },
    take: 100,
  });
  for (const r of due)
    await d.adminQueue.add(
      'data-request',
      { task: 'data-request', tenantId: r.tenantId, requestId: r.id },
      { jobId: `dr-${r.id}` },
    );
  if (overdue.length || due.length)
    d.log.info({ webhooks: overdue.length, dataRequests: due.length }, 'admin work re-queued');
  return { webhooks: overdue.length, dataRequests: due.length };
}

/** Heartbeat for Super Admin › System Health: written every 30 s, expires after 2 minutes. */
export async function heartbeat(
  redis: { set(k: string, v: string, mode: 'EX', s: number): Promise<unknown> },
  clamdPing: () => Promise<boolean>,
  now: () => Date,
) {
  const clamd = await clamdPing().then(
    (ok) => (ok ? 'ok' : 'down'),
    () => 'down',
  );
  await redis.set('md:health:worker', JSON.stringify({ at: now().getTime(), clamd }), 'EX', 120);
}
