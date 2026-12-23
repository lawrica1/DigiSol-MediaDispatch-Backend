/**
 * Compose and publishing pipeline (SDD):
 *   Draft → (Approval, 3.4) → Scheduled → Queued → Publishing → Published | Partially published | Failed (actionable)
 * One master post has one version per channel. Versions follow the master until the user edits them ("unlinked").
 * Preflight runs on every save and before scheduling; Publish is refused while any version has a blocker.
 */
import { createHash } from 'node:crypto';
import { AppError } from '@md/core';
import {
  connector,
  LIMITS,
  type AdaptedPost,
  type FixAction,
  type Issue,
  type MasterInput,
  type MediaItem,
  type PlatformId,
} from '@md/connectors';
import { Prisma, withTenant, type TenantTx } from '@md/db';
import { applyFix as applyPreflightFix, preflight, type PreflightResult } from '@md/preflight';
import {
  emit,
  pickMedia,
  postToOptions,
  readOptions,
  rollupMaster,
  resolveMediaItem,
  triggerPublish,
  versionToPost,
  type Queues,
} from '@md/publishing';
import type { AppContext } from '../context.js';
import { afterEdit, approvalGate } from './approval-gate.js';
import { audit } from './audit.js';
import type { Actor } from './channels.js';

export interface PostInput {
  title?: string | undefined;
  body: string;
  link?: string | undefined;
  hashtags?: string[] | undefined;
  mediaIds: string[];
  channelIds: string[];
  aiAssisted?: boolean | undefined;
}

export interface VersionPatch {
  body?: string | undefined;
  title?: string | undefined;
  link?: string | undefined;
  settings?: Record<string, unknown> | undefined;
  alt?: Record<string, string> | undefined;
  linked?: boolean | undefined;
}

const EDITABLE = new Set(['draft', 'in_review', 'approved', 'failed']);
const asJson = (v: unknown) => v as Prisma.InputJsonValue;
const idemKey = (versionId: string, revision: number) =>
  createHash('sha256').update(`${versionId}:${revision}`).digest('hex');

type ChannelRow = {
  id: string;
  platform: string;
  postingRules: unknown;
  health: string;
  tokenExpiresAt: Date | null;
  scopes: string[];
};

/**
 * Media items for a post. `strict` (choosing media for a post) refuses files that are unknown, trashed, not scanned
 * or whose usage rights expired. Reading a post never fails on its media: the executor stops a version whose media
 * became unusable after it was chosen.
 */
async function mediaFor(
  tx: TenantTx,
  ctx: AppContext,
  workspaceId: string,
  ids: string[],
  strict = false,
): Promise<Map<string, MediaItem>> {
  if (!ids.length) return new Map();
  const rows = await tx.mediaAsset.findMany({
    where: { id: { in: ids }, workspaceId, ...(strict ? { deletedAt: null } : {}) },
  });
  if (strict) {
    if (rows.length !== new Set(ids).size)
      throw new AppError('validation_failed', 'unknown media', { mediaIds: 'unknown' });
    const now = ctx.now();
    if (rows.some((r) => r.scanStatus !== 'clean'))
      throw new AppError('validation_failed', 'media not scanned', { mediaIds: 'not_scanned' });
    if (rows.some((r) => r.rightsExpireAt && r.rightsExpireAt <= now))
      throw new AppError('validation_failed', 'media rights expired', { mediaIds: 'rights_expired' });
  }
  const presign = (key: string, expiresS: number) => ctx.storage.presignGet(key, { expiresS });
  const items = await Promise.all(
    rows.map((r) => resolveMediaItem(r, ctx.config.MEDIA_PUBLIC_BASE_URL, presign, null, 3600)),
  );
  return new Map(items.map((m) => [m.id, m]));
}

function adaptFor(ch: ChannelRow, master: MasterInput, settings: Record<string, unknown>): AdaptedPost {
  const rules = (ch.postingRules ?? {}) as {
    signature?: string;
    defaultHashtags?: string[];
    boardId?: string;
    language?: string;
  };
  const m: MasterInput = {
    ...master,
    body: rules.signature ? `${master.body.trim()}\n\n${rules.signature}` : master.body,
    hashtags: [...(master.hashtags ?? []), ...(rules.defaultHashtags ?? [])],
  };
  const s = { ...settings };
  if (ch.platform === 'pinterest' && rules.boardId && !s.boardId) s.boardId = rules.boardId;
  if (rules.language && !s.language) s.language = rules.language;
  return connector(ch.platform as PlatformId).adapt(m, s);
}

async function loadMaster(tx: TenantTx, a: Actor, id: string) {
  const p = await tx.masterPost.findFirst({
    where: { id, workspaceId: a.workspaceId, deletedAt: null },
    include: { versions: { include: { channel: true } }, media: true },
  });
  if (!p) throw new AppError('not_found', 'post');
  return p;
}

function masterInput(
  p: { title: string | null; body: string; link: string | null; hashtags: string[] },
  media: MediaItem[],
): MasterInput {
  return {
    body: p.body,
    media,
    hashtags: p.hashtags,
    ...(p.title ? { title: p.title } : {}),
    ...(p.link ? { link: p.link } : {}),
  };
}

/** Re-creates linked versions from the master; keeps each version's platform settings. */
async function syncVersions(tx: TenantTx, ctx: AppContext, a: Actor, postId: string) {
  const p = await loadMaster(tx, a, postId);
  const media = await mediaFor(
    tx,
    ctx,
    a.workspaceId,
    p.media.filter((m) => !m.postVersionId).map((m) => m.mediaAssetId),
  );
  const masterMedia = pickMedia(p.media, '__master__')
    .map((m) => media.get(m.mediaAssetId)!)
    .filter(Boolean);
  for (const v of p.versions) {
    if (!v.linked || v.status === 'published') continue;
    const cur = readOptions(v.options);
    const adapted = adaptFor(v.channel, masterInput(p, masterMedia), cur.settings);
    await tx.postVersion.update({
      where: { id: v.id },
      data: {
        body: adapted.body,
        options: asJson(postToOptions(adapted, cur.alt)),
        revision: { increment: 1 },
      },
    });
  }
}

async function setChannels(tx: TenantTx, ctx: AppContext, a: Actor, postId: string, channelIds: string[]) {
  const chans = await tx.channel.findMany({
    where: { id: { in: channelIds }, workspaceId: a.workspaceId, deletedAt: null },
  });
  if (chans.length !== new Set(channelIds).size)
    throw new AppError('validation_failed', 'unknown channel', { channelIds: 'unknown' });
  const existing = await tx.postVersion.findMany({ where: { masterPostId: postId } });
  for (const v of existing) {
    if (!channelIds.includes(v.channelId) && v.status !== 'published')
      await tx.postVersion.delete({ where: { id: v.id } });
  }
  for (const ch of chans) {
    if (existing.some((v) => v.channelId === ch.id)) continue;
    await tx.postVersion.create({
      data: {
        tenantId: a.tenantId,
        masterPostId: postId,
        channelId: ch.id,
        platform: ch.platform,
        body: '',
        options: asJson({ format: 'text', settings: {} }),
        createdBy: a.userId,
      },
    });
  }
}

async function setMasterMedia(tx: TenantTx, ctx: AppContext, a: Actor, postId: string, ids: string[]) {
  await mediaFor(tx, ctx, a.workspaceId, ids, true);
  await tx.postMedia.deleteMany({ where: { masterPostId: postId, postVersionId: null } });
  if (ids.length) {
    await tx.postMedia.createMany({
      data: ids.map((mediaAssetId, position) => ({
        tenantId: a.tenantId,
        masterPostId: postId,
        mediaAssetId,
        position,
        createdBy: a.userId,
      })),
    });
  }
}

export async function createPost(ctx: AppContext, a: Actor, input: PostInput) {
  const id = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const p = await tx.masterPost.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: a.workspaceId,
        title: input.title ?? null,
        body: input.body,
        link: input.link ?? null,
        hashtags: input.hashtags ?? [],
        aiAssisted: input.aiAssisted ?? false,
        createdBy: a.userId,
      },
    });
    await setMasterMedia(tx, ctx, a, p.id, input.mediaIds);
    await setChannels(tx, ctx, a, p.id, input.channelIds);
    await syncVersions(tx, ctx, a, p.id);
    await tx.postEvent.create({
      data: {
        tenantId: a.tenantId,
        masterPostId: p.id,
        type: 'created',
        toStatus: 'draft',
        actorId: a.userId,
      },
    });
    return p.id;
  });
  await runPreflight(ctx, a, id);
  return getPost(ctx, a, id);
}

export async function updatePost(ctx: AppContext, a: Actor, id: string, input: PostInput) {
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const p = await loadMaster(tx, a, id);
    if (!EDITABLE.has(p.status))
      throw new AppError('conflict', `post is ${p.status}; unschedule it before editing`);
    await tx.masterPost.update({
      where: { id },
      data: {
        title: input.title ?? null,
        body: input.body,
        link: input.link ?? null,
        hashtags: input.hashtags ?? [],
        aiAssisted: input.aiAssisted ?? p.aiAssisted,
        revision: { increment: 1 },
      },
    });
    await setMasterMedia(tx, ctx, a, id, input.mediaIds);
    await setChannels(tx, ctx, a, id, input.channelIds);
    await syncVersions(tx, ctx, a, id);
    await afterEdit(tx, id);
  });
  await runPreflight(ctx, a, id);
  return getPost(ctx, a, id);
}

export async function updateVersion(
  ctx: AppContext,
  a: Actor,
  postId: string,
  versionId: string,
  patch: VersionPatch,
) {
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const p = await loadMaster(tx, a, postId);
    if (!EDITABLE.has(p.status) && p.status !== 'partially_published')
      throw new AppError('conflict', `post is ${p.status}`);
    const v = p.versions.find((x) => x.id === versionId);
    if (!v) throw new AppError('not_found', 'version');
    if (v.status === 'published') throw new AppError('conflict', 'version already published');
    const cur = readOptions(v.options);
    const next = {
      ...cur,
      settings: { ...cur.settings, ...(patch.settings ?? {}) },
      ...(patch.alt ? { alt: { ...(cur.alt ?? {}), ...patch.alt } } : {}),
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.link !== undefined ? { link: patch.link } : {}),
    };
    const textEdited = patch.body !== undefined || patch.title !== undefined || patch.link !== undefined;
    await tx.postVersion.update({
      where: { id: versionId },
      data: {
        ...(patch.body !== undefined ? { body: patch.body } : {}),
        options: asJson(next),
        linked: patch.linked ?? (textEdited ? false : v.linked),
        revision: { increment: 1 },
      },
    });
    if (patch.linked === true) await syncVersions(tx, ctx, a, postId);
    // A channel edit changes what reviewers approved: bump the post revision so earlier approvals no longer count.
    await tx.masterPost.update({ where: { id: postId }, data: { revision: { increment: 1 } } });
    await afterEdit(tx, postId);
  });
  await runPreflight(ctx, a, postId);
  return getPost(ctx, a, postId);
}

async function preflightContext(
  tx: TenantTx,
  a: Actor,
  v: { id: string; channelId: string; platform: string; channel: ChannelRow },
  runAt: Date,
  now: Date,
  aiAssisted: boolean,
) {
  const L = LIMITS[v.platform as PlatformId];
  const rate = L.rates.find((r) => r.scope === 'channel' && (r.window === '24h' || r.window === 'day'));
  const since = new Date(now.getTime() - 86_400_000);
  const used = rate
    ? await tx.publishJob.count({
        where: { status: 'succeeded', updatedAt: { gte: since }, postVersion: { channelId: v.channelId } },
      })
    : 0;
  const recent = await tx.postVersion.findMany({
    where: {
      channelId: v.channelId,
      status: 'published',
      publishedAt: { gte: new Date(now.getTime() - 30 * 86_400_000) },
      NOT: { id: v.id },
    },
    select: { body: true },
    take: 50,
    orderBy: { publishedAt: 'desc' },
  });
  const kit = await tx.brandKit.findFirst({
    where: { workspaceId: a.workspaceId, deletedAt: null },
    orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
  });
  let xBudget: { spentUsd: number; capUsd: number } | undefined;
  if (v.platform === 'x') {
    const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const spent = await tx.postVersion.aggregate({
      _sum: { costUsd: true },
      where: { platform: 'x', publishedAt: { gte: month } },
    });
    const t = await tx.tenant.findUniqueOrThrow({
      where: { id: a.tenantId },
      select: { xMonthlyCapUsd: true },
    });
    xBudget = { spentUsd: Number(spent._sum.costUsd ?? 0), capUsd: Number(t.xMonthlyCapUsd) };
  }
  return {
    channel: {
      health: v.channel.health as never,
      tokenExpiresAt: v.channel.tokenExpiresAt?.toISOString() ?? null,
      scopes: v.channel.scopes.length ? v.channel.scopes : undefined,
    },
    ...(rate ? { quota: { used, max: rate.budget ?? rate.max, window: '24 h' } } : {}),
    ...(xBudget ? { xBudget } : {}),
    ...(kit ? { brand: { bannedWords: kit.bannedWords } } : {}),
    recentBodies: recent.map((r) => r.body),
    runAt,
    now,
    aiAssisted,
  };
}

/** Runs Preflight on every unpublished version, stores the result and marks versions ready or blocked. */
export async function runPreflight(
  ctx: AppContext,
  a: Actor,
  postId: string,
  runAt?: Date,
): Promise<Record<string, PreflightResult>> {
  const now = ctx.now();
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const p = await loadMaster(tx, a, postId);
    const allIds = [...new Set(p.media.map((m) => m.mediaAssetId))];
    const media = await mediaFor(tx, ctx, a.workspaceId, allIds);
    const rows = allIds.length ? await tx.mediaAsset.findMany({ where: { id: { in: allIds } } }) : [];
    const mediaUsable = new Map(
      rows.map((r) => [
        r.id,
        !r.deletedAt && r.scanStatus === 'clean' && !(r.rightsExpireAt && r.rightsExpireAt <= now),
      ]),
    );
    const out: Record<string, PreflightResult> = {};
    for (const v of p.versions) {
      if (
        v.status === 'published' ||
        v.status === 'publishing' ||
        v.status === 'queued' ||
        v.status === 'handoff_pending'
      )
        continue;
      const alt = readOptions(v.options).alt ?? {};
      const items = pickMedia(p.media, v.id).map((m) => {
        const it = media.get(m.mediaAssetId)!;
        const al = m.altText ?? alt[m.mediaAssetId];
        return al ? { ...it, altText: al } : it;
      });
      const post = versionToPost(v, items);
      const r = preflight(post, await preflightContext(tx, a, v, runAt ?? now, now, p.aiAssisted));
      // Media Library rule (3.3): trashed, unscanned or rights-expired files block the version.
      const bad = pickMedia(p.media, v.id).filter((m) => !mediaUsable.get(m.mediaAssetId));
      if (bad.length) {
        r.issues.unshift({
          code: 'media_unusable',
          severity: 'blocker',
          field: 'media',
          message: {
            en: 'A photo or video can no longer be used: its usage rights expired, it was removed or it has not passed the virus scan. Replace it.',
            fr: 'Une photo ou vidéo ne peut plus être utilisée : droits expirés, supprimée ou non analysée. Remplacez-la.',
          },
          source: 'media-library',
        });
        r.counts.blocker++;
        r.ok = false;
      }
      out[v.id] = r;
      const status = v.status === 'failed' ? 'failed' : r.ok ? 'ready' : 'blocked';
      await tx.postVersion.update({ where: { id: v.id }, data: { preflight: asJson(r.issues), status } });
    }
    return out;
  });
}

export async function fixVersion(
  ctx: AppContext,
  a: Actor,
  postId: string,
  versionId: string,
  fix: FixAction['id'],
) {
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const p = await loadMaster(tx, a, postId);
    const v = p.versions.find((x) => x.id === versionId);
    if (!v || v.status === 'published') throw new AppError('not_found', 'version');
    const media = await mediaFor(
      tx,
      ctx,
      a.workspaceId,
      pickMedia(p.media, v.id).map((m) => m.mediaAssetId),
    );
    const post = versionToPost(
      v,
      pickMedia(p.media, v.id).map((m) => media.get(m.mediaAssetId)!),
    );
    const fixed = applyPreflightFix(post, fix);
    const cur = readOptions(v.options);
    if (fixed.media.length !== post.media.length) {
      // Keep only the media the fix kept, as version-specific media.
      await tx.postMedia.deleteMany({ where: { postVersionId: v.id } });
      await tx.postMedia.createMany({
        data: fixed.media.map((m, position) => ({
          tenantId: a.tenantId,
          masterPostId: postId,
          postVersionId: v.id,
          mediaAssetId: m.id,
          position,
          createdBy: a.userId,
        })),
      });
    }
    await tx.postVersion.update({
      where: { id: v.id },
      data: {
        body: fixed.body,
        options: asJson(postToOptions(fixed, cur.alt)),
        linked: false,
        revision: { increment: 1 },
      },
    });
    await tx.postEvent.create({
      data: {
        tenantId: a.tenantId,
        masterPostId: postId,
        postVersionId: v.id,
        type: 'auto_fix',
        actorId: a.userId,
        data: { fix },
      },
    });
  });
  await runPreflight(ctx, a, postId);
  return getPost(ctx, a, postId);
}

/** Schedules (runAt in the future) or publishes now. Refused while any version has a Preflight blocker. */
export async function schedule(
  ctx: AppContext,
  a: Actor,
  postId: string,
  when: { runAt?: Date | undefined; timezone?: string | undefined },
) {
  const now = ctx.now();
  const runAt = when.runAt && when.runAt.getTime() > now.getTime() ? when.runAt : now;
  const results = await runPreflight(ctx, a, postId, runAt);
  const blocked = Object.entries(results).filter(([, r]) => !r.ok);
  if (blocked.length) {
    throw new AppError(
      'validation_failed',
      'preflight blockers',
      Object.fromEntries(
        blocked.map(([id, r]) => [
          id,
          r.issues
            .filter((i) => i.severity === 'blocker')
            .map((i) => i.code)
            .join(','),
        ]),
      ),
    );
  }
  const triggers = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const p = await loadMaster(tx, a, postId);
    if (!EDITABLE.has(p.status)) throw new AppError('conflict', `post is ${p.status}`);
    if (p.status === 'in_review')
      throw new AppError('conflict', 'post is waiting for approval', { approval: 'pending' });
    await approvalGate(tx, a.workspaceId, {
      id: p.id,
      campaignId: p.campaignId,
      revision: p.revision,
      platforms: p.versions.map((v) => v.platform),
    });
    const versions = p.versions.filter((v) => v.status === 'ready');
    if (!versions.length)
      throw new AppError('validation_failed', 'no channel to publish to', { channelIds: 'required' });
    await tx.schedule.updateMany({ where: { masterPostId: postId, active: true }, data: { active: false } });
    await tx.schedule.create({
      data: {
        tenantId: a.tenantId,
        masterPostId: postId,
        runAt,
        timezone: when.timezone ?? 'Africa/Douala',
        createdBy: a.userId,
      },
    });
    const jobs: { id: string }[] = [];
    for (const v of versions) {
      const key = idemKey(v.id, v.revision);
      const job = await tx.publishJob.upsert({
        where: { idempotencyKey: key },
        update: { status: 'pending', nextRunAt: runAt, lastError: Prisma.DbNull, pending: Prisma.DbNull },
        create: {
          tenantId: a.tenantId,
          postVersionId: v.id,
          idempotencyKey: key,
          nextRunAt: runAt,
          revision: v.revision,
        },
      });
      jobs.push({ id: job.id });
      await tx.postVersion.update({
        where: { id: v.id },
        data: { status: 'queued', lastError: Prisma.DbNull },
      });
    }
    const status = runAt.getTime() > now.getTime() + 5_000 ? 'scheduled' : 'queued';
    await tx.masterPost.update({ where: { id: postId }, data: { status } });
    await tx.postEvent.create({
      data: {
        tenantId: a.tenantId,
        masterPostId: postId,
        type: status === 'scheduled' ? 'scheduled' : 'publish_now',
        fromStatus: p.status,
        toStatus: status,
        actorId: a.userId,
        data: { runAt: runAt.toISOString(), versions: versions.length },
      },
    });
    return jobs;
  });
  for (const j of triggers)
    await triggerPublish(ctx.queues as Queues, { tenantId: a.tenantId, publishJobId: j.id }, runAt, now);
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: runAt > now ? 'post.scheduled' : 'post.published_now',
    entityType: 'post',
    entityId: postId,
    data: { runAt: runAt.toISOString(), versions: triggers.length },
    ...a.meta,
  });
  await emit(ctx.redis, a.tenantId, { type: 'post.updated', workspaceId: a.workspaceId, id: postId });
  return getPost(ctx, a, postId);
}

export async function unschedule(ctx: AppContext, a: Actor, postId: string) {
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const p = await loadMaster(tx, a, postId);
    if (p.status !== 'scheduled') throw new AppError('conflict', `post is ${p.status}`);
    await tx.schedule.updateMany({ where: { masterPostId: postId, active: true }, data: { active: false } });
    await tx.publishJob.updateMany({
      where: { status: 'pending', attempt: 0, postVersion: { masterPostId: postId } },
      data: { status: 'cancelled' },
    });
    await tx.postVersion.updateMany({
      where: { masterPostId: postId, status: 'queued' },
      data: { status: 'ready' },
    });
    await tx.masterPost.update({ where: { id: postId }, data: { status: 'draft' } });
    await tx.postEvent.create({
      data: {
        tenantId: a.tenantId,
        masterPostId: postId,
        type: 'unscheduled',
        fromStatus: 'scheduled',
        toStatus: 'draft',
        actorId: a.userId,
      },
    });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'post.unscheduled',
    entityType: 'post',
    entityId: postId,
    ...a.meta,
  });
  await emit(ctx.redis, a.tenantId, { type: 'post.updated', workspaceId: a.workspaceId, id: postId });
  return getPost(ctx, a, postId);
}

/** "Fix & retry": a failed version gets a new revision (new idempotency key) and goes out now. */
export async function retryVersion(ctx: AppContext, a: Actor, postId: string, versionId: string) {
  const now = ctx.now();
  await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.postVersion.updateMany({
      where: { id: versionId, masterPostId: postId, status: 'failed' },
      data: { status: 'draft' },
    }),
  );
  const results = await runPreflight(ctx, a, postId);
  const r = results[versionId];
  if (!r) throw new AppError('conflict', 'only failed versions can be retried');
  if (!r.ok) {
    await withTenant(ctx.db, a.tenantId, (tx) =>
      tx.postVersion.update({ where: { id: versionId }, data: { status: 'failed' } }),
    );
    throw new AppError('validation_failed', 'preflight blockers', {
      [versionId]: r.issues
        .filter((i) => i.severity === 'blocker')
        .map((i) => i.code)
        .join(','),
    });
  }
  const jobId = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const v = await tx.postVersion.update({
      where: { id: versionId },
      data: { status: 'queued', lastError: Prisma.DbNull, revision: { increment: 1 } },
    });
    await tx.publishJob.updateMany({
      where: { postVersionId: versionId, status: { in: ['held', 'failed_retryable', 'pending'] } },
      data: { status: 'cancelled' },
    });
    const job = await tx.publishJob.create({
      data: {
        tenantId: a.tenantId,
        postVersionId: versionId,
        idempotencyKey: idemKey(versionId, v.revision),
        nextRunAt: now,
        revision: v.revision,
      },
    });
    await tx.postEvent.create({
      data: {
        tenantId: a.tenantId,
        masterPostId: postId,
        postVersionId: versionId,
        type: 'retry',
        toStatus: 'queued',
        actorId: a.userId,
      },
    });
    await rollupMaster(tx, a.tenantId, postId, now);
    return job.id;
  });
  await triggerPublish(ctx.queues as Queues, { tenantId: a.tenantId, publishJobId: jobId }, now, now);
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'post.retry',
    entityType: 'post_version',
    entityId: versionId,
    ...a.meta,
  });
  await emit(ctx.redis, a.tenantId, { type: 'post.updated', workspaceId: a.workspaceId, id: postId });
  return getPost(ctx, a, postId);
}

/** A held attempt (platform without "already posted?" lookup): a person checked the account and tells us. */
export async function resolveHeld(
  ctx: AppContext,
  a: Actor,
  postId: string,
  versionId: string,
  outcome: { wentOut: boolean; url?: string | undefined },
) {
  const now = ctx.now();
  if (!outcome.wentOut) return retryVersion(ctx, a, postId, versionId);
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const job = await tx.publishJob.findFirst({
      where: {
        postVersionId: versionId,
        status: 'held',
        postVersion: { masterPostId: postId, masterPost: { workspaceId: a.workspaceId } },
      },
    });
    if (!job) throw new AppError('not_found', 'held attempt');
    await tx.publishJob.update({ where: { id: job.id }, data: { status: 'succeeded' } });
    await tx.postVersion.update({
      where: { id: versionId },
      data: {
        status: 'published',
        externalUrl: outcome.url ?? null,
        publishedAt: now,
        lastError: Prisma.DbNull,
      },
    });
    await tx.postEvent.create({
      data: {
        tenantId: a.tenantId,
        masterPostId: postId,
        postVersionId: versionId,
        type: 'confirmed_published',
        toStatus: 'published',
        actorId: a.userId,
        data: { url: outcome.url ?? null },
      },
    });
    await rollupMaster(tx, a.tenantId, postId, now);
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'post.confirmed_published',
    entityType: 'post_version',
    entityId: versionId,
    ...a.meta,
  });
  await emit(ctx.redis, a.tenantId, { type: 'post.updated', workspaceId: a.workspaceId, id: postId });
  return getPost(ctx, a, postId);
}

export async function deletePost(ctx: AppContext, a: Actor, postId: string) {
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const p = await loadMaster(tx, a, postId);
    if (!EDITABLE.has(p.status) || p.versions.some((v) => v.status === 'published'))
      throw new AppError('conflict', 'only unpublished drafts can be deleted');
    await tx.masterPost.update({
      where: { id: postId },
      data: { deletedAt: ctx.now(), status: 'cancelled' },
    });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'post.deleted',
    entityType: 'post',
    entityId: postId,
    ...a.meta,
  });
}

export async function getPost(ctx: AppContext, a: Actor, id: string) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const p = await loadMaster(tx, a, id);
    const sched = await tx.schedule.findFirst({ where: { masterPostId: id, active: true } });
    const events = await tx.postEvent.findMany({
      where: { masterPostId: id },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    const jobs = await tx.publishJob.findMany({
      where: { postVersion: { masterPostId: id } },
      orderBy: { createdAt: 'desc' },
    });
    const media = await mediaFor(tx, ctx, a.workspaceId, [...new Set(p.media.map((m) => m.mediaAssetId))]);
    return {
      id: p.id,
      workspaceId: p.workspaceId,
      title: p.title,
      body: p.body,
      link: p.link,
      hashtags: p.hashtags,
      status: p.status,
      aiAssisted: p.aiAssisted,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      runAt: sched?.runAt ?? null,
      timezone: sched?.timezone ?? null,
      media: pickMedia(p.media, '__master__').map((m) => ({
        ...media.get(m.mediaAssetId)!,
        position: m.position,
      })),
      versions: p.versions
        .sort((x, y) => x.platform.localeCompare(y.platform))
        .map((v) => {
          const o = readOptions(v.options);
          const job = jobs.find((j) => j.postVersionId === v.id && j.status !== 'cancelled');
          return {
            id: v.id,
            channelId: v.channelId,
            channelName: v.channel.name,
            channelHandle: v.channel.handle,
            channelHealth: v.channel.health,
            platform: v.platform,
            format: o.format,
            title: o.title ?? null,
            link: o.link ?? null,
            body: v.body,
            settings: o.settings,
            alt: o.alt ?? {},
            linked: v.linked,
            status: v.status,
            issues: (v.preflight ?? []) as unknown as Issue[],
            externalId: v.externalId,
            externalUrl: v.externalUrl,
            publishedAt: v.publishedAt,
            lastError: v.lastError as Record<string, unknown> | null,
            media: pickMedia(p.media, v.id).map((m) => m.mediaAssetId),
            job: job ? { status: job.status, attempt: job.attempt, nextRunAt: job.nextRunAt } : null,
          };
        }),
      events: events.map((e) => ({
        id: e.id,
        type: e.type,
        fromStatus: e.fromStatus,
        toStatus: e.toStatus,
        actorType: e.actorType,
        data: e.data as Record<string, unknown>,
        createdAt: e.createdAt,
        postVersionId: e.postVersionId,
      })),
    };
  });
}

export async function listPosts(
  ctx: AppContext,
  a: Actor,
  q: { status?: string | undefined; limit: number },
) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const rows = await tx.masterPost.findMany({
      where: {
        workspaceId: a.workspaceId,
        deletedAt: null,
        ...(q.status ? { status: q.status as never } : {}),
      },
      include: {
        versions: { select: { platform: true, status: true } },
        schedules: { where: { active: true }, select: { runAt: true } },
      },
      orderBy: { updatedAt: 'desc' },
      take: q.limit,
    });
    return rows.map((p) => ({
      id: p.id,
      title: p.title,
      excerpt: p.body.slice(0, 140),
      status: p.status,
      runAt: p.schedules[0]?.runAt ?? null,
      updatedAt: p.updatedAt,
      platforms: p.versions.map((v) => ({ platform: v.platform, status: v.status })),
    }));
  });
}

export async function listMedia(ctx: AppContext, a: Actor) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const rows = await tx.mediaAsset.findMany({
      where: {
        workspaceId: a.workspaceId,
        deletedAt: null,
        scanStatus: 'clean',
        OR: [{ rightsExpireAt: null }, { rightsExpireAt: { gt: ctx.now() } }],
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const presign = (key: string, expiresS: number) => ctx.storage.presignGet(key, { expiresS });
    return Promise.all(
      rows.map(async (r) => ({
        ...(await resolveMediaItem(r, ctx.config.MEDIA_PUBLIC_BASE_URL, presign, null, 3600)),
        source: r.source,
      })),
    );
  });
}

/** Dashboard: what goes out today, what failed, which channels need attention, last 7 days. */
export async function dashboard(ctx: AppContext, a: Actor) {
  const now = ctx.now();
  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);
  const dayEnd = new Date(dayStart.getTime() + 86_400_000);
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const ws = { masterPost: { workspaceId: a.workspaceId, deletedAt: null } };
    const [todays, failedVersions, channels, published7d, scheduledCount] = await Promise.all([
      tx.schedule.findMany({
        where: {
          active: true,
          runAt: { gte: dayStart, lt: dayEnd },
          masterPost: { workspaceId: a.workspaceId, deletedAt: null },
        },
        include: { masterPost: { include: { versions: { select: { platform: true, status: true } } } } },
        orderBy: { runAt: 'asc' },
      }),
      tx.postVersion.findMany({
        where: { status: 'failed', ...ws },
        include: {
          masterPost: { select: { id: true, title: true, body: true } },
          channel: { select: { name: true } },
        },
        orderBy: { updatedAt: 'desc' },
        take: 20,
      }),
      tx.channel.findMany({
        where: { workspaceId: a.workspaceId, deletedAt: null },
        orderBy: { platform: 'asc' },
      }),
      tx.postVersion.count({ where: { status: 'published', publishedAt: { gte: weekAgo }, ...ws } }),
      tx.masterPost.count({ where: { workspaceId: a.workspaceId, deletedAt: null, status: 'scheduled' } }),
    ]);
    const attention = channels.filter((c) => c.health !== 'connected');
    return {
      kpis: {
        scheduledToday: todays.length,
        scheduled: scheduledCount,
        published7d,
        needsAction: failedVersions.length,
        channelsNeedingAttention: attention.length,
        channels: channels.length,
      },
      today: todays.map((s) => ({
        postId: s.masterPostId,
        runAt: s.runAt,
        title: s.masterPost.title ?? s.masterPost.body.slice(0, 80),
        status: s.masterPost.status,
        platforms: s.masterPost.versions.map((v) => ({ platform: v.platform, status: v.status })),
      })),
      failed: failedVersions.map((v) => ({
        postId: v.masterPost.id,
        versionId: v.id,
        platform: v.platform,
        channelName: v.channel.name,
        title: v.masterPost.title ?? v.masterPost.body.slice(0, 80),
        error: v.lastError as Record<string, unknown> | null,
        updatedAt: v.updatedAt,
      })),
      channels: channels.map((c) => ({
        id: c.id,
        platform: c.platform,
        name: c.name,
        health: c.health,
        healthDetail: c.healthDetail,
        tokenExpiresAt: c.tokenExpiresAt,
      })),
    };
  });
}
