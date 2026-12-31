/**
 * MediaDispatch worker: publish jobs, mail, webhook processing, Media Library scans, Creative/Video Studio renders,
 * engagement (inbox replies, inbox and insights sync, report files) and maintenance (reconcile every minute, token
 * refresh hourly, channel health every 6 hours, trash purge daily, plus the 3.4 schedules below), and 3.5 money,
 * messaging and SEO jobs (invoice PDFs, SMS sends, crawls, rank checks, payment reconciliation).
 * Stateless; run several replicas behind the same Redis.
 */
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { pino } from 'pino';
import { KeyRing } from '@md/core/crypto';
import { createDb } from '@md/db';
import { buildProviders, publicFetch } from '@md/growth';
import { bootApps, credentialEnv, type FetchLike } from '@md/admin';
import { ClamdScanner, ContentCredentials, S3Storage } from '@md/media';
import { FrameRenderer, runMediaJob, runRenderJob, type StudioDeps } from '@md/studio';
import {
  createQueues,
  HttpMediaReader,
  MemoryMailer,
  platformApps,
  QUEUE,
  runPublishJob,
  SmtpMailer,
  type EngagePayload,
  type GrowthPayload,
  type MailPayload,
  type NotifyDeps,
  type MaintenanceTask,
  type MediaPayload,
  type RenderPayload,
  type PublishPayload,
  type WebhookPayload,
  type AdminPayload,
} from '@md/publishing';
import { emitFromWorker, heartbeat, requeueDue, runAdminJob, type AdminDeps } from './admin.js';
import { loadWorkerConfig, redisConnection } from './config.js';
import { healthChecks, purgeTrash, reconcile, refreshTokens, type MaintenanceDeps } from './maintenance.js';
import { processWebhook } from './webhooks.js';
import {
  paymentReconcile,
  runGrowthJob,
  seoSchedule,
  smsRelease,
  webhookHooks,
  type GrowthDeps,
} from './growth.js';
import { runReply, runReportJob, syncInbox, syncInsights, type ReportDeps } from './engage.js';
import {
  approvalReminders,
  boostPacer,
  engageSync,
  inboxSla,
  notificationDigest,
  recurringPosts,
  scheduledReports,
  type ScanDeps,
} from './engage-scan.js';

const config = loadWorkerConfig();
const log = pino({
  level: config.LOG_LEVEL,
  base: { service: 'md-worker' },
  redact: {
    paths: ['*.accessToken', '*.refreshToken', '*.token', '*.secret', 'err.config'],
    censor: '[redacted]',
  },
  timestamp: pino.stdTimeFunctions.isoTime,
});
const connection = redisConnection(config.REDIS_URL);
const prefix = config.QUEUE_PREFIX;
const queues = createQueues(connection, prefix);
const pub = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2 });
pub.on('error', (err) => log.error({ err }, 'redis error'));

const db = createDb({ url: config.DATABASE_URL, max: config.PUBLISH_CONCURRENCY + 4 });
const sysDb = createDb({ url: config.DATABASE_SYSTEM_URL, max: 4 });
const keys = new KeyRing(config.MASTER_KEY, config.MASTER_KEY_PREVIOUS);
// Connector app credentials: console values (Super Admin › Platform App Credentials) ahead of the environment.
const buildApps = async () =>
  platformApps(
    {
      ...process.env,
      ...credentialEnv(
        await sysDb.platformCredential.findMany({ select: { key: true, valueEnc: true } }),
        (b, c) => keys.openPlatform(b, c),
        (key, err) => log.error({ key, err }, 'platform credential does not open'),
      ),
    },
    config.CONNECTORS_MODE,
    config.PUBLIC_WEB_URL,
  );
const apps = await bootApps(
  buildApps,
  () => platformApps(process.env, config.CONNECTORS_MODE, config.PUBLIC_WEB_URL),
  { everyMs: 5 * 60_000, onError: (err) => log.error({ err }, 'connector credentials could not be loaded') },
);
const media = new HttpMediaReader();
const mailer = config.SMTP_URL ? new SmtpMailer(config.SMTP_URL, config.MAIL_FROM, log) : new MemoryMailer();
const deps: MaintenanceDeps = { db, sysDb, keys, apps, media, queues, redis: pub, log };

// Media Library and Studio
const storage = new S3Storage({
  endpoint: config.S3_ENDPOINT,
  region: config.S3_REGION,
  bucket: config.S3_BUCKET,
  accessKeyId: config.S3_ACCESS_KEY_ID,
  secretAccessKey: config.S3_SECRET_ACCESS_KEY,
  ...(config.S3_PUBLIC_ENDPOINT ? { publicEndpoint: config.S3_PUBLIC_ENDPOINT } : {}),
});
const presign = (key: string, expiresS: number) => storage.presignGet(key, { expiresS });
const credentials =
  config.C2PA_CERT_PEM && config.C2PA_KEY_PEM
    ? ContentCredentials.fromPem(config.C2PA_CERT_PEM, config.C2PA_KEY_PEM)
    : config.NODE_ENV === 'production'
      ? null
      : await ContentCredentials.development().catch((err: unknown) => {
          log.warn({ err }, 'no development Content Credentials: AI media disabled');
          return null;
        });
let renderer: Promise<FrameRenderer> | null = null;
const studio: StudioDeps = {
  db,
  storage,
  scanner: new ClamdScanner(config.CLAMD_HOST, config.CLAMD_PORT),
  redis: pub,
  log,
  credentials,
  // Chromium starts on the first render, then stays up for the worker's life.
  renderer: () =>
    (renderer ??= FrameRenderer.launch(config.CHROMIUM_PATH ?? process.env.PW_CHROMIUM_PATH, false).catch(
      (err: unknown) => {
        renderer = null;
        throw err;
      },
    )),
  usdToXaf: config.USD_XAF,
  tts: { ...(config.TTS_URL ? { url: config.TTS_URL } : {}), sandbox: config.NODE_ENV !== 'production' },
};

// Security, settings and admin (3.6): signed webhooks, data export and deletion
const admin: AdminDeps = {
  db,
  sysDb,
  keys,
  // Webhook receivers are reached only on public addresses, with redirects never followed.
  fetch: publicFetch() as unknown as FetchLike,
  adminQueue: queues.admin,
  storage: { put: (k, b, t) => storage.put(k, b, t), deletePrefix: (p) => storage.deletePrefix(p) },
  pdf: async (html) => (await studio.renderer()).documentPdf(html),
  log,
  now: () => new Date(),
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
const events = (
  tenantId: string,
  type: Parameters<typeof emitFromWorker>[2],
  data: Record<string, unknown>,
) => emitFromWorker(admin, tenantId, type, data);

// Plan, engage, measure (3.4)
const notify: NotifyDeps = (deps.notify = {
  db,
  log,
  mailer,
  redis: pub,
  now: () => new Date(),
  publicWebUrl: config.PUBLIC_WEB_URL,
  mailDelivers: true,
});
const engage: ReportDeps = {
  db,
  keys,
  apps,
  media,
  queues,
  redis: pub,
  notify,
  log,
  storage: { put: (k, b, t) => storage.put(k, b, t), presignGet: (k, o) => storage.presignGet(k, o) },
  pdf: async (html) => (await studio.renderer()).documentPdf(html),
  onReportReady: (tenantId, e) => events(tenantId, 'report.ready', e),
  onInboxMessages: (tenantId, e) => events(tenantId, 'inbox.message_received', e),
};
const scan: ScanDeps = { ...engage, sysDb, engageQueue: queues.engage, once: pub };

// Money, messaging, AI and SEO (3.5). Sandbox payment records live in Redis, shared with the API.
const growth: GrowthDeps = {
  db,
  sysDb,
  providers: buildProviders(config, {
    store: { get: (k) => pub.get(k), set: (k, v, ttl) => pub.set(k, v, 'EX', ttl) },
    checkoutBase: `${config.PUBLIC_WEB_URL}/en/billing/sandbox-checkout`,
  }),
  config,
  log,
  now: () => new Date(),
  publicWebUrl: config.PUBLIC_WEB_URL,
  growthQueue: queues.growth,
  storage: { put: (k, b, t) => storage.put(k, b, t) },
  pdf: engage.pdf,
  events,
};
const growthHooks = webhookHooks(growth);

const workers = [
  new Worker<PublishPayload>(
    QUEUE.publish,
    (job) =>
      runPublishJob(
        {
          db,
          keys,
          apps,
          media,
          mediaBaseUrl: config.MEDIA_PUBLIC_BASE_URL,
          presign,
          onOutcome: async (tenantId, e) => {
            if (e.outcome === 'published' || e.outcome === 'failed')
              await events(tenantId, e.outcome === 'published' ? 'post.published' : 'post.failed', e);
          },
          queues,
          redis: pub,
          log,
        },
        job.data,
      ),
    { connection, prefix, concurrency: config.PUBLISH_CONCURRENCY, lockDuration: 10 * 60_000 },
  ),
  new Worker<MailPayload>(QUEUE.mail, (job) => mailer.send(job.data), { connection, prefix, concurrency: 4 }),
  new Worker<WebhookPayload>(
    QUEUE.webhooks,
    (job) => processWebhook({ sysDb, db, notify, growth: growthHooks }, job.data.webhookId),
    {
      connection,
      prefix,
      concurrency: 4,
    },
  ),
  new Worker<MediaPayload>(QUEUE.media, (job) => runMediaJob(studio, job.data.tenantId, job.data.assetId), {
    connection,
    prefix,
    concurrency: config.MEDIA_CONCURRENCY,
    lockDuration: 5 * 60_000,
  }),
  new Worker<RenderPayload>(
    QUEUE.render,
    (job) => runRenderJob(studio, job.data.tenantId, job.data.renderJobId),
    {
      connection,
      prefix,
      concurrency: config.RENDER_CONCURRENCY,
      lockDuration: 30 * 60_000,
    },
  ),
  new Worker<EngagePayload>(
    QUEUE.engage,
    async (job) => {
      const p = job.data;
      switch (p.task) {
        case 'reply':
          return runReply(engage, p.tenantId, p.messageId);
        case 'sync-inbox':
          return syncInbox(engage, p.tenantId, p.channelId);
        case 'sync-insights':
          return syncInsights(engage, p.tenantId, p.channelId);
        case 'report':
          return runReportJob(engage, p.tenantId, p.reportRunId);
      }
    },
    { connection, prefix, concurrency: config.ENGAGE_CONCURRENCY, lockDuration: 5 * 60_000 },
  ),
  new Worker<GrowthPayload>(QUEUE.growth, (job) => runGrowthJob(growth, job.data), {
    connection,
    prefix,
    concurrency: config.GROWTH_CONCURRENCY,
    lockDuration: 10 * 60_000,
  }),
  new Worker<AdminPayload>(QUEUE.admin, (job) => runAdminJob(admin, job.data), {
    connection,
    prefix,
    concurrency: 8,
    // a whole-organisation deletion can take minutes
    lockDuration: 15 * 60_000,
  }),
  new Worker<{ task: MaintenanceTask }>(
    QUEUE.maintenance,
    async (job) => {
      switch (job.data.task) {
        case 'reconcile':
          return reconcile(deps);
        case 'refresh-tokens':
          return refreshTokens(deps);
        case 'health-checks':
          return healthChecks(deps);
        case 'purge-trash':
          return purgeTrash({ db, sysDb, log, storage }, config.TRASH_DAYS);
        case 'engage-sync':
          return engageSync(scan);
        case 'recurring-posts':
          return recurringPosts(scan);
        case 'approval-reminders':
          return approvalReminders(scan);
        case 'inbox-sla':
          return inboxSla(scan);
        case 'scheduled-reports':
          return scheduledReports(scan);
        case 'boost-pacer':
          return boostPacer(scan);
        case 'notification-digest':
          return notificationDigest(scan);
        case 'payment-reconcile':
          return paymentReconcile(growth);
        case 'sms-release':
          return smsRelease(growth);
        case 'seo-schedule':
          return seoSchedule(growth);
        case 'admin-requeue':
          return requeueDue(admin);
      }
    },
    { connection, prefix, concurrency: 1 },
  ),
];
for (const w of workers) {
  w.on('failed', (job, err) => log.error({ queue: w.name, jobId: job?.id, err }, 'job failed'));
  w.on('error', (err) => log.error({ queue: w.name, err }, 'worker error'));
}

await queues.maintenance.upsertJobScheduler('reconcile', { every: 60_000 }, { data: { task: 'reconcile' } });
await queues.maintenance.upsertJobScheduler(
  'refresh-tokens',
  { every: 60 * 60_000 },
  { data: { task: 'refresh-tokens' } },
);
await queues.maintenance.upsertJobScheduler(
  'health-checks',
  { every: 6 * 60 * 60_000 },
  { data: { task: 'health-checks' } },
);
await queues.maintenance.upsertJobScheduler(
  'purge-trash',
  { every: 24 * 60 * 60_000 },
  { data: { task: 'purge-trash' } },
);
const MIN = 60_000;
for (const [task, every] of [
  ['engage-sync', 15 * MIN],
  ['recurring-posts', 5 * MIN],
  ['approval-reminders', 30 * MIN],
  ['inbox-sla', 5 * MIN],
  ['scheduled-reports', 10 * MIN],
  ['boost-pacer', 15 * MIN],
  ['notification-digest', 15 * MIN],
  ['payment-reconcile', 2 * MIN],
  ['sms-release', 5 * MIN],
  ['seo-schedule', 24 * 60 * MIN],
  ['admin-requeue', 10 * MIN],
] as const)
  await queues.maintenance.upsertJobScheduler(task, { every }, { data: { task } });
// Heartbeat for Super Admin › System Health.
const clamd = new ClamdScanner(config.CLAMD_HOST, config.CLAMD_PORT);
const beat = () =>
  heartbeat(
    pub,
    () => clamd.ping(),
    () => new Date(),
  ).catch((err: unknown) => log.warn({ err }, 'heartbeat failed'));
await beat();
const beatTimer = setInterval(() => void beat(), 30_000);
beatTimer.unref();
log.info(
  {
    mode: config.CONNECTORS_MODE,
    contentCredentials: !!credentials,
    concurrency: config.PUBLISH_CONCURRENCY,
    platforms: apps.available(),
    sandbox: growth.providers.sandbox,
  },
  'MediaDispatch worker started',
);

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  log.info({ signal }, 'shutting down (finishing current jobs)');
  await Promise.allSettled(workers.map((w) => w.close()));
  if (renderer) await renderer.then((r) => r.close()).catch(() => undefined);
  await Promise.allSettled([queues.close(), pub.quit(), db.$disconnect(), sysDb.$disconnect()]);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
