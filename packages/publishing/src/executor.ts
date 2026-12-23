/**
 * Publish job executor (worker). Postgres holds the job state; each run:
 *   1. claims the job (status guard, so a duplicate trigger is a no-op),
 *   2. refreshes the channel token if it is about to expire,
 *   3. re-runs the platform rules (content may have changed since scheduling),
 *   4. publishes, or resumes platform processing, or — after an ambiguous failure — first looks for the post an
 *      earlier attempt may have created (or holds the job for a person when the platform has no lookup),
 *   5. records the outcome, sets the next run with backoff, updates channel health, rolls up the master post and
 *      emits a live event.
 */
import {
  connector,
  isConnectorError,
  type AdaptedPost,
  type ChannelAuth,
  type MediaReader,
  type PublishResult,
} from '@md/connectors';
import type { KeyRing } from '@md/core/crypto';
import { Prisma, withTenant, type Db, type TenantTx } from '@md/db';
import type { Redis } from 'ioredis';
import type { PlatformApps } from './apps.js';
import { emit } from './events.js';
import { resolveMediaItem, type PresignGet } from './media.js';
import { backoffMs, canRetry, xCostUsd } from './policy.js';
import { pickMedia, readOptions, versionToPost } from './post.js';
import { triggerPublish, type PublishPayload, type Queues } from './queues.js';
import { rollup, type VersionState } from './rollup.js';
import { loadChannelAuth, storeChannelAuth } from './vault.js';

export interface ExecutorDeps {
  db: Db;
  keys: KeyRing;
  apps: PlatformApps;
  media: MediaReader;
  mediaBaseUrl: string;
  /** presigned GETs for Media Library uploads (3.3); demo media keeps using mediaBaseUrl */
  presign?: PresignGet;
  queues: Pick<Queues, 'publish'>;
  redis?: Pick<Redis, 'publish'>;
  now?: () => Date;
  log: {
    info(o: object, m: string): void;
    warn(o: object, m: string): void;
    error(o: object, m: string): void;
  };
  random?: () => number;
  /** told about each finished attempt (outbound webhooks post.published / post.failed) */
  onOutcome?: (
    tenantId: string,
    e: { postId: string; versionId: string; platform: string; outcome: Outcome; workspaceId: string },
  ) => Promise<void>;
}

export type Outcome =
  'skipped' | 'early' | 'published' | 'processing' | 'handoff' | 'retry_scheduled' | 'failed' | 'held';

const REFRESH_MARGIN_MS = 5 * 60 * 1000;
/** Platform processing (video transcode, container) may take long; give up after this, counted from the first attempt. */
const PROCESSING_LIMIT_MS = 24 * 60 * 60 * 1000;

interface Loaded {
  tenantId: string;
  /** media in the version that can no longer be used */
  unusable: number;
  job: {
    id: string;
    attempt: number;
    firstAttemptAt: Date;
    pending: unknown;
    lastError: unknown;
    revision: number;
  };
  version: {
    id: string;
    masterPostId: string;
    channelId: string;
    platform: string;
    body: string;
    options: unknown;
  };
  workspaceId: string;
  channel: { id: string; health: string; tokenExpiresAt: Date | null };
  post: AdaptedPost;
  auth: ChannelAuth;
}

const asJson = (v: unknown) => v as Prisma.InputJsonValue;

async function load(
  tx: TenantTx,
  deps: ExecutorDeps,
  p: PublishPayload,
  now: Date,
): Promise<Loaded | 'skipped' | { early: Date }> {
  const job = await tx.publishJob.findUnique({
    where: { id: p.publishJobId },
    include: {
      postVersion: {
        include: { channel: true, masterPost: { select: { workspaceId: true, deletedAt: true } } },
      },
    },
  });
  if (!job || !['pending', 'failed_retryable'].includes(job.status)) return 'skipped';
  if (job.nextRunAt.getTime() > now.getTime() + 2_000) return { early: job.nextRunAt };
  const v = job.postVersion;
  if (v.masterPost.deletedAt || v.channel.deletedAt) {
    await tx.publishJob.update({ where: { id: job.id }, data: { status: 'cancelled' } });
    return 'skipped';
  }
  const claimed = await tx.publishJob.updateMany({
    where: { id: job.id, status: { in: ['pending', 'failed_retryable'] } },
    data: {
      status: 'running',
      lockedAt: now,
      attempt: job.pending ? undefined : { increment: 1 },
      firstAttemptAt: job.firstAttemptAt ?? now,
    },
  });
  if (claimed.count === 0) return 'skipped';

  const mediaRows = await tx.postMedia.findMany({ where: { masterPostId: v.masterPostId } });
  const chosen = pickMedia(mediaRows, v.id);
  const assets = await tx.mediaAsset.findMany({ where: { id: { in: chosen.map((m) => m.mediaAssetId) } } });
  const alt = readOptions(v.options).alt ?? {};
  const items = [];
  // Media that is no longer usable (trashed, not clean, or its usage rights expired after scheduling) stops the
  // version with a plain reason instead of going out.
  const unusable = chosen.filter((m) => {
    const a = assets.find((x) => x.id === m.mediaAssetId);
    return !a || a.deletedAt || a.scanStatus !== 'clean' || (a.rightsExpireAt && a.rightsExpireAt <= now);
  }).length;
  for (const m of chosen) {
    const a = assets.find((x) => x.id === m.mediaAssetId);
    if (a) items.push(await resolveMediaItem(a, deps.mediaBaseUrl, deps.presign, m.altText ?? alt[a.id]));
  }
  const auth = await loadChannelAuth(tx, deps.keys, p.tenantId, v.channelId);
  await tx.postVersion.update({ where: { id: v.id }, data: { status: 'publishing' } });
  return {
    tenantId: p.tenantId,
    job: {
      id: job.id,
      attempt: job.pending ? job.attempt : job.attempt + 1,
      firstAttemptAt: job.firstAttemptAt ?? now,
      pending: job.pending,
      lastError: job.lastError,
      revision: job.revision,
    },
    version: v,
    workspaceId: v.masterPost.workspaceId,
    channel: { id: v.channel.id, health: v.channel.health, tokenExpiresAt: v.channel.tokenExpiresAt },
    post: versionToPost(v, items),
    auth,
    unusable,
  };
}

/**
 * Recomputes the master post status from its versions and records the transition.
 * Versions of one post publish in parallel: the master row is locked first so concurrent roll-ups run one after
 * the other, and (READ COMMITTED) each then reads the versions the others have committed. Without the lock two
 * last versions finishing together could both see the other still "publishing" and leave the post stuck. NO KEY UPDATE (not UPDATE) so it does not conflict with the key-share locks that inserts of
 * child rows (events) already hold in the same transactions.
 */
export async function rollupMaster(
  tx: TenantTx,
  tenantId: string,
  masterPostId: string,
  now: Date,
): Promise<string> {
  await tx.$queryRaw`SELECT id FROM master_posts WHERE id = ${masterPostId}::uuid FOR NO KEY UPDATE`;
  const versions = await tx.postVersion.findMany({ where: { masterPostId }, select: { status: true } });
  const master = await tx.masterPost.findUniqueOrThrow({
    where: { id: masterPostId },
    select: { status: true },
  });
  const sched = await tx.schedule.findFirst({
    where: { masterPostId, active: true },
    select: { runAt: true },
  });
  const active = versions.filter(
    (v) => v.status !== 'draft' && v.status !== 'ready' && v.status !== 'blocked',
  );
  if (!active.length) return master.status;
  const next = rollup(
    active.map((v) => v.status as VersionState),
    !!sched && sched.runAt > now,
  );
  if (next !== master.status) {
    await tx.masterPost.update({ where: { id: masterPostId }, data: { status: next } });
    await tx.postEvent.create({
      data: {
        tenantId,
        masterPostId,
        type: 'status',
        fromStatus: master.status,
        toStatus: next,
        actorType: 'system',
      },
    });
  }
  return next;
}

export async function runPublishJob(deps: ExecutorDeps, p: PublishPayload): Promise<Outcome> {
  const now = deps.now?.() ?? new Date();
  const loaded = await withTenant(deps.db, p.tenantId, (tx) => load(tx, deps, p, now));
  if (loaded === 'skipped') return 'skipped';
  if ('early' in loaded) {
    await triggerPublish(deps.queues as Queues, p, loaded.early, now);
    return 'early';
  }
  const { job, post, channel } = loaded;
  let auth = loaded.auth;
  const c = connector(post.platform);
  const ctx = deps.apps.context(post.platform, deps.media);
  const log = { tenantId: p.tenantId, publishJobId: job.id, platform: post.platform, attempt: job.attempt };

  let result: PublishResult | undefined;
  let error: unknown;
  try {
    // 2. token refresh
    if (c.refresh && auth.expiresAt && Date.parse(auth.expiresAt) - now.getTime() < REFRESH_MARGIN_MS) {
      auth = await c.refresh(auth, ctx);
      const fresh = auth;
      await withTenant(deps.db, p.tenantId, async (tx) => {
        await storeChannelAuth(tx, deps.keys, p.tenantId, channel.id, fresh);
        await tx.channel.update({
          where: { id: channel.id },
          data: { tokenExpiresAt: fresh.expiresAt ? new Date(fresh.expiresAt) : null },
        });
      });
    }
    if (loaded.unusable) {
      return await finish(deps, loaded, now, {
        kind: 'failed',
        error: {
          kind: 'validation',
          code: 'media_unusable',
          message:
            'A photo or video in this post can no longer be used (its usage rights expired or it was removed). Replace it and publish again.',
        },
      });
    }
    const pending = job.pending as { step: string; ref: string; data?: Record<string, string> } | null;
    if (pending && c.resume) {
      if (now.getTime() - job.firstAttemptAt.getTime() > PROCESSING_LIMIT_MS) {
        return await finish(deps, loaded, now, {
          kind: 'failed',
          error: {
            kind: 'validation',
            message: 'The platform did not finish processing within 24 hours.',
            code: 'processing_timeout',
          },
        });
      }
      result = await c.resume(pending, auth, ctx, post);
    } else {
      // 3. platform rules again
      const blockers = c.validate(post).filter((i) => i.severity === 'blocker');
      if (blockers.length) {
        return await finish(deps, loaded, now, {
          kind: 'failed',
          error: {
            kind: 'validation',
            code: 'preflight_blocked',
            message: blockers.map((b) => b.message.en).join(' '),
            issues: blockers,
          },
        });
      }
      // 4. ambiguity: never post twice
      const last = job.lastError as { ambiguous?: boolean } | null;
      if (last?.ambiguous) {
        if (!c.findExisting) {
          return await finish(deps, loaded, now, { kind: 'held' });
        }
        const hit = await c.findExisting(post, auth, new Date(job.firstAttemptAt.getTime() - 60_000), ctx);
        if (hit) {
          deps.log.info(log, 'found post from an earlier attempt');
          result = { status: 'published', externalId: hit.externalId, ...(hit.url ? { url: hit.url } : {}) };
        }
      }
      result ??= await c.publish(post, auth, ctx);
    }
  } catch (e) {
    error = e;
  }

  if (result) {
    if (result.status === 'published') return finish(deps, loaded, now, { kind: 'published', result });
    if (result.status === 'handoff') return finish(deps, loaded, now, { kind: 'handoff', result });
    return finish(deps, loaded, now, {
      kind: 'processing',
      pending: result.pending,
      retryInMs: result.retryInMs,
    });
  }

  if (isConnectorError(error)) {
    deps.log.warn(
      { ...log, kind: error.kind, code: error.platformCode, msg: error.message },
      'publish attempt failed',
    );
    const err = { ...error.toJSON() };
    if (error.retryable)
      return finish(deps, loaded, now, {
        kind: 'retry',
        error: err,
        retryAfterMs: error.retryAfterMs,
        health: error.channelHealth,
      });
    return finish(deps, loaded, now, { kind: 'failed', error: err, health: error.channelHealth });
  }
  // Unknown failure (bug, media store down): we cannot know whether the platform received it, so treat as ambiguous.
  deps.log.error({ ...log, err: error }, 'publish attempt crashed');
  return finish(deps, loaded, now, {
    kind: 'retry',
    error: {
      kind: 'internal',
      message: (error as Error)?.message ?? 'unknown error',
      ambiguous: true,
      retryable: true,
    },
  });
}

type Finish =
  | { kind: 'published'; result: Extract<PublishResult, { status: 'published' }> }
  | { kind: 'handoff'; result: Extract<PublishResult, { status: 'handoff' }> }
  | { kind: 'processing'; pending: unknown; retryInMs: number }
  | {
      kind: 'retry';
      error: Record<string, unknown>;
      retryAfterMs?: number | undefined;
      health?: string | undefined;
    }
  | { kind: 'failed'; error: Record<string, unknown>; health?: string | undefined }
  | { kind: 'held' };

async function finish(deps: ExecutorDeps, l: Loaded, now: Date, f: Finish): Promise<Outcome> {
  const { job, version } = l;
  let outcome: Outcome = 'failed';
  let nextRun: Date | undefined;
  const tenantId = l.tenantId;
  const masterStatus = await withTenant(deps.db, tenantId, async (tx) => {
    const ev = (type: string, data: object, to?: string) =>
      tx.postEvent.create({
        data: {
          tenantId,
          masterPostId: version.masterPostId,
          postVersionId: version.id,
          type,
          toStatus: to ?? null,
          actorType: 'system',
          data: asJson(data),
        },
      });

    switch (f.kind) {
      case 'published': {
        outcome = 'published';
        await tx.publishJob.update({
          where: { id: job.id },
          data: {
            status: 'succeeded',
            externalId: f.result.externalId,
            pending: Prisma.DbNull,
            lockedAt: null,
          },
        });
        await tx.postVersion.update({
          where: { id: version.id },
          data: {
            status: 'published',
            externalId: f.result.externalId,
            externalUrl: f.result.url ?? null,
            publishedAt: now,
            lastError: Prisma.DbNull,
            ...(l.post.platform === 'x' ? { costUsd: xCostUsd(l.post.body) } : {}),
          },
        });
        await ev(
          'published',
          {
            externalId: f.result.externalId,
            url: f.result.url,
            attempt: job.attempt,
            ...(f.result.detail ? { detail: f.result.detail } : {}),
          },
          'published',
        );
        if (l.channel.health === 'rate_limited' || l.channel.health === 'platform_outage') {
          await tx.channel.update({
            where: { id: l.channel.id },
            data: { health: 'connected', healthDetail: null, lastHealthAt: now },
          });
        }
        break;
      }
      case 'handoff': {
        outcome = 'handoff';
        await tx.publishJob.update({
          where: { id: job.id },
          data: { status: 'succeeded', pending: Prisma.DbNull, lockedAt: null },
        });
        await tx.postVersion.update({
          where: { id: version.id },
          data: {
            status: 'handoff_pending',
            lastError: asJson({ handoff: f.result.instructions, deepLink: f.result.deepLink }),
          },
        });
        await ev('handoff_ready', { instructions: f.result.instructions }, 'handoff_pending');
        break;
      }
      case 'processing': {
        outcome = 'processing';
        nextRun = new Date(now.getTime() + f.retryInMs);
        await tx.publishJob.update({
          where: { id: job.id },
          data: { status: 'pending', pending: asJson(f.pending), nextRunAt: nextRun, lockedAt: null },
        });
        await tx.postVersion.update({ where: { id: version.id }, data: { status: 'publishing' } });
        break;
      }
      case 'retry': {
        const delay = backoffMs(job.attempt, f.retryAfterMs, deps.random);
        const at = new Date(now.getTime() + delay);
        if (canRetry(job.attempt, job.firstAttemptAt, at)) {
          outcome = 'retry_scheduled';
          nextRun = at;
          await tx.publishJob.update({
            where: { id: job.id },
            data: { status: 'failed_retryable', lastError: asJson(f.error), nextRunAt: at, lockedAt: null },
          });
          await tx.postVersion.update({
            where: { id: version.id },
            data: { status: 'queued', lastError: asJson(f.error) },
          });
          await ev('attempt_failed', { attempt: job.attempt, nextRunAt: at.toISOString(), error: f.error });
        } else {
          outcome = 'failed';
          await tx.publishJob.update({
            where: { id: job.id },
            data: {
              status: 'failed_permanent',
              lastError: asJson({ ...f.error, exhausted: true }),
              lockedAt: null,
            },
          });
          await tx.postVersion.update({
            where: { id: version.id },
            data: { status: 'failed', lastError: asJson({ ...f.error, exhausted: true }) },
          });
          await ev('failed', { attempt: job.attempt, error: f.error, exhausted: true }, 'failed');
        }
        if (f.health)
          await tx.channel.update({
            where: { id: l.channel.id },
            data: {
              health: f.health as never,
              healthDetail: String(f.error.message ?? '').slice(0, 300),
              lastHealthAt: now,
            },
          });
        break;
      }
      case 'failed': {
        outcome = 'failed';
        await tx.publishJob.update({
          where: { id: job.id },
          data: {
            status: 'failed_permanent',
            lastError: asJson(f.error),
            pending: Prisma.DbNull,
            lockedAt: null,
          },
        });
        await tx.postVersion.update({
          where: { id: version.id },
          data: { status: 'failed', lastError: asJson(f.error) },
        });
        await ev('failed', { attempt: job.attempt, error: f.error }, 'failed');
        if (f.health)
          await tx.channel.update({
            where: { id: l.channel.id },
            data: {
              health: f.health as never,
              healthDetail: String(f.error.message ?? '').slice(0, 300),
              lastHealthAt: now,
            },
          });
        break;
      }
      case 'held': {
        outcome = 'held';
        const err = {
          kind: 'ambiguous',
          code: 'needs_confirmation',
          message: 'An earlier attempt may have reached the platform. Check the account, then confirm.',
          ambiguous: true,
        };
        await tx.publishJob.update({
          where: { id: job.id },
          data: { status: 'held', lastError: asJson(err), lockedAt: null },
        });
        await tx.postVersion.update({
          where: { id: version.id },
          data: { status: 'failed', lastError: asJson(err) },
        });
        await ev('held', err, 'failed');
        break;
      }
    }
    return rollupMaster(tx, tenantId, version.masterPostId, now);
  });

  if (nextRun)
    await triggerPublish(deps.queues as Queues, { tenantId: tenantId, publishJobId: job.id }, nextRun, now);
  await emit(deps.redis, tenantId, {
    type: 'post.updated',
    workspaceId: l.workspaceId,
    id: version.masterPostId,
    status: masterStatus,
  });
  deps.log.info(
    { tenantId: tenantId, publishJobId: job.id, platform: l.post.platform, outcome, attempt: job.attempt },
    'publish job finished',
  );
  await deps
    .onOutcome?.(tenantId, {
      postId: version.masterPostId,
      versionId: version.id,
      platform: l.post.platform,
      outcome,
      workspaceId: l.workspaceId,
    })
    .catch((err: unknown) => deps.log.error({ err }, 'publish outcome hook failed'));
  return outcome;
}
