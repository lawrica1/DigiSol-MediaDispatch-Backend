/** BullMQ queues. Postgres is the source of truth for every job; Redis only triggers work at the right time. */
import { Queue, type ConnectionOptions } from 'bullmq';

export const QUEUE = {
  publish: 'md-publish',
  mail: 'md-mail',
  maintenance: 'md-maintenance',
  webhooks: 'md-webhooks',
  media: 'md-media',
  render: 'md-render',
  engage: 'md-engage',
  growth: 'md-growth',
  admin: 'md-admin',
} as const;

/** Security, settings and admin (3.6): one signed webhook attempt, or one data export / deletion. */
export type AdminPayload =
  | { task: 'webhook'; tenantId: string; deliveryId: string }
  | { task: 'data-request'; tenantId: string; requestId: string };

/** Media Library (3.3): scan, sniff, normalise and promote one upload. */
export interface MediaPayload {
  tenantId: string;
  assetId: string;
}

/** Export & Resize, AI images and video renders (3.3). */
export interface RenderPayload {
  tenantId: string;
  renderJobId: string;
}

export interface PublishPayload {
  tenantId: string;
  publishJobId: string;
}

export interface MailPayload {
  to: string;
  subject: string;
  text: string;
  html?: string;
  template: string;
}

export interface WebhookPayload {
  webhookId: string;
}

/**
 * Plan, engage, measure (3.4). Each task names its own Postgres row; the worker re-reads it under RLS.
 * A reply is sent once (attempts 1): a platform may have delivered it even when the call failed, so a person retries.
 */
export type EngagePayload =
  | { task: 'reply'; tenantId: string; messageId: string }
  | { task: 'sync-insights' | 'sync-inbox'; tenantId: string; channelId: string }
  | { task: 'report'; tenantId: string; reportRunId: string };

/**
 * Billing, SMS and SEO (3.5). Payment callbacks go through the webhooks queue like every other provider event.
 * SMS sends are delivered once (attempts 1): a provider may have taken a message even when the call failed.
 */
export type GrowthPayload =
  | { task: 'invoice-pdf'; tenantId: string; invoiceId: string }
  | { task: 'sms-broadcast'; tenantId: string; broadcastId: string }
  | { task: 'sms-send'; tenantId: string; messageId: string }
  | { task: 'seo-crawl'; tenantId: string; crawlId: string }
  | { task: 'seo-ranks'; tenantId: string; siteId: string };

export type MaintenanceTask =
  | 'reconcile'
  | 'refresh-tokens'
  | 'health-checks'
  | 'purge-trash'
  | 'engage-sync'
  | 'recurring-posts'
  | 'approval-reminders'
  | 'inbox-sla'
  | 'scheduled-reports'
  | 'boost-pacer'
  | 'notification-digest'
  | 'payment-reconcile'
  | 'sms-release'
  | 'seo-schedule'
  | 'admin-requeue';

export interface Queues {
  publish: Queue<PublishPayload>;
  mail: Queue<MailPayload>;
  maintenance: Queue<{ task: MaintenanceTask }>;
  webhooks: Queue<WebhookPayload>;
  media: Queue<MediaPayload>;
  render: Queue<RenderPayload>;
  engage: Queue<EngagePayload>;
  growth: Queue<GrowthPayload>;
  admin: Queue<AdminPayload>;
  close(): Promise<void>;
}

export function createQueues(connection: ConnectionOptions, prefix = 'md'): Queues {
  const opts = { connection, prefix };
  const publish = new Queue<PublishPayload>(QUEUE.publish, {
    ...opts,
    // Our own retry policy lives in the executor (Postgres state); BullMQ delivers once per trigger.
    defaultJobOptions: { attempts: 1, removeOnComplete: 1000, removeOnFail: 5000 },
  });
  const mail = new Queue<MailPayload>(QUEUE.mail, {
    ...opts,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 30_000 },
      removeOnComplete: 1000,
      removeOnFail: 5000,
    },
  });
  const maintenance = new Queue<{ task: MaintenanceTask }>(QUEUE.maintenance, {
    ...opts,
    defaultJobOptions: { removeOnComplete: 100, removeOnFail: 500 },
  });
  const webhooks = new Queue<WebhookPayload>(QUEUE.webhooks, {
    ...opts,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 10_000 },
      removeOnComplete: 1000,
      removeOnFail: 5000,
    },
  });
  const media = new Queue<MediaPayload>(QUEUE.media, {
    ...opts,
    defaultJobOptions: {
      attempts: 4,
      backoff: { type: 'exponential', delay: 15_000 },
      removeOnComplete: 1000,
      removeOnFail: 5000,
    },
  });
  const render = new Queue<RenderPayload>(QUEUE.render, {
    ...opts,
    // A render records its own failure in Postgres (render_jobs.error); one retry covers a worker restart.
    defaultJobOptions: {
      attempts: 2,
      backoff: { type: 'fixed', delay: 20_000 },
      removeOnComplete: 1000,
      removeOnFail: 5000,
    },
  });
  const engage = new Queue<EngagePayload>(QUEUE.engage, {
    ...opts,
    defaultJobOptions: { attempts: 1, removeOnComplete: 1000, removeOnFail: 5000 },
  });
  const growth = new Queue<GrowthPayload>(QUEUE.growth, {
    ...opts,
    defaultJobOptions: { attempts: 1, removeOnComplete: 1000, removeOnFail: 5000 },
  });
  // Attempts and retries are tracked in Postgres (webhook_deliveries, data_requests); BullMQ delivers once.
  const admin = new Queue<AdminPayload>(QUEUE.admin, {
    ...opts,
    defaultJobOptions: { attempts: 1, removeOnComplete: 1000, removeOnFail: 5000 },
  });
  return {
    publish,
    mail,
    maintenance,
    webhooks,
    media,
    render,
    engage,
    growth,
    admin,
    close: async () => {
      await Promise.all([
        publish.close(),
        mail.close(),
        maintenance.close(),
        webhooks.close(),
        media.close(),
        render.close(),
        engage.close(),
        growth.close(),
        admin.close(),
      ]);
    },
  };
}

/**
 * Triggers a publish job at `runAt`. The BullMQ job id is derived from the job id and run time, so the same
 * trigger is never queued twice, while a rescheduled run gets a fresh trigger.
 */
export async function triggerPublish(q: Queues, payload: PublishPayload, runAt: Date, now = new Date()) {
  await q.publish.add('publish', payload, {
    jobId: `${payload.publishJobId}-${runAt.getTime()}`,
    delay: Math.max(0, runAt.getTime() - now.getTime()),
  });
}
