/**
 * Media Library (3.3): uploads go straight from the browser to storage through a presigned PUT into quarantine/;
 * the worker scans and promotes them (md-media). The API never streams file bodies and hands out short-lived
 * presigned GETs only for files that passed the scan. Rights and consent live on each asset; expired rights stop
 * an asset from being attached to posts or exported.
 */
import { randomUUID } from 'node:crypto';
import { AppError } from '@md/core';
import { withTenant, type TenantTx } from '@md/db';
import { ACCEPTED, MAX_BYTES, cleanName } from '@md/media';
import type { AppContext } from '../context.js';
import { audit } from './audit.js';
import type { Actor } from './channels.js';

type Row = Awaited<ReturnType<TenantTx['mediaAsset']['findFirstOrThrow']>> & {
  tags?: { tag: { name: string } }[];
};

export const VIEWS = [
  'all',
  'images',
  'videos',
  'audio',
  'documents',
  'brand',
  'ai',
  'expiring',
  'pending',
  'trash',
] as const;
export type View = (typeof VIEWS)[number];

export interface Rights {
  consent?: boolean | null;
  holder?: string | null;
  source?: string | null;
  licence?: string | null;
  note?: string | null;
}

const DAY = 86_400_000;
const GET_TTL = 3600;

export function quarantineKey(tenantId: string, id: string) {
  return `quarantine/${tenantId}/${id}`;
}

/** An asset can be placed in a design or attached to a post only when all of these hold. */
export function usable(r: Pick<Row, 'scanStatus' | 'deletedAt' | 'rightsExpireAt'>, now: Date) {
  return r.scanStatus === 'clean' && !r.deletedAt && !(r.rightsExpireAt && r.rightsExpireAt <= now);
}

async function out(ctx: AppContext, r: Row, now: Date) {
  const clean = r.scanStatus === 'clean' && !r.deletedAt;
  const demo = r.storageKey.startsWith('demo/');
  const url = !clean
    ? null
    : demo
      ? new URL(r.storageKey.replace(/^demo\/[^/]+\//, ''), ctx.config.MEDIA_PUBLIC_BASE_URL).toString()
      : await ctx.storage.presignGet(r.storageKey, { expiresS: GET_TTL });
  const rights = (r.rights ?? {}) as Rights;
  return {
    id: r.id,
    kind: r.kind,
    mime: r.mime,
    name: r.originalName ?? r.storageKey.split('/').pop() ?? 'file',
    bytes: Number(r.bytes),
    width: r.width,
    height: r.height,
    durationMs: r.durationMs,
    altText: r.altText,
    source: r.source,
    aiGenerated: r.aiGenerated,
    c2pa: r.c2pa,
    isPlaceholder: r.isPlaceholder,
    scanStatus: r.scanStatus,
    scanDetail: r.scanStatus === 'clean' ? null : r.scanDetail,
    rights: {
      consent: typeof rights.consent === 'boolean' ? rights.consent : null,
      holder: rights.holder ?? null,
      source: rights.source ?? null,
      licence: rights.licence ?? null,
      note: rights.note ?? null,
    },
    rightsExpireAt: r.rightsExpireAt,
    expiring: !!r.rightsExpireAt && r.rightsExpireAt.getTime() - now.getTime() < 30 * DAY,
    expired: !!r.rightsExpireAt && r.rightsExpireAt <= now,
    usable: usable(r, now) && !r.isPlaceholder,
    folderId: r.folderId,
    designId: r.designId,
    tags: (r.tags ?? []).map((t) => t.tag.name),
    url,
    thumbUrl:
      clean && r.thumbKey
        ? await ctx.storage.presignGet(r.thumbKey, { expiresS: GET_TTL })
        : clean && r.kind === 'image'
          ? url
          : null,
    downloadUrl:
      clean && !demo
        ? await ctx.storage.presignGet(r.storageKey, { expiresS: 600, filename: r.originalName ?? undefined })
        : url,
    createdAt: r.createdAt,
    deletedAt: r.deletedAt,
  };
}
export type MediaOut = Awaited<ReturnType<typeof out>>;

async function find(tx: TenantTx, a: Actor, id: string) {
  const r = await tx.mediaAsset.findFirst({
    where: { id, workspaceId: a.workspaceId },
    include: { tags: { include: { tag: true } } },
  });
  if (!r) throw new AppError('not_found');
  return r;
}

// ── Uploads ──────────────────────────────────────────────────────────────────────────────────────────────────────
export async function startUpload(
  ctx: AppContext,
  a: Actor,
  p: { name: string; mime: string; bytes: number; folderId?: string | undefined },
) {
  await ctx.limiter.hit('studio:upload', a.userId);
  const acc = ACCEPTED[p.mime];
  if (!acc) throw new AppError('validation_failed', 'type not accepted', { mime: 'not_accepted' });
  if (p.bytes < 1 || p.bytes > MAX_BYTES[acc.kind])
    throw new AppError('validation_failed', 'file too large', { bytes: `max_${MAX_BYTES[acc.kind]}` });
  const id = randomUUID();
  const qk = quarantineKey(a.tenantId, id);
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    if (
      p.folderId &&
      !(await tx.folder.findFirst({ where: { id: p.folderId, workspaceId: a.workspaceId, deletedAt: null } }))
    )
      throw new AppError('validation_failed', 'unknown folder', { folderId: 'unknown' });
    await tx.mediaAsset.create({
      data: {
        id,
        tenantId: a.tenantId,
        workspaceId: a.workspaceId,
        folderId: p.folderId ?? null,
        kind: acc.kind,
        mime: p.mime,
        bytes: BigInt(p.bytes),
        storageKey: `pending/${a.tenantId}/${id}`,
        quarantineKey: qk,
        checksum: '-',
        source: 'upload',
        originalName: cleanName(p.name),
        createdBy: a.userId,
      },
    });
  });
  const uploadUrl = await ctx.storage.presignPut(qk, {
    contentType: p.mime,
    contentLength: p.bytes,
    expiresS: 900,
  });
  return { id, uploadUrl, method: 'PUT' as const, headers: { 'content-type': p.mime } };
}

export async function completeUpload(ctx: AppContext, a: Actor, id: string) {
  const r = await withTenant(ctx.db, a.tenantId, (tx) => find(tx, a, id));
  if (r.scanStatus !== 'pending' || !r.quarantineKey)
    throw new AppError('conflict', 'upload already processed');
  const head = await ctx.storage.head(r.quarantineKey);
  if (!head) throw new AppError('conflict', 'upload not received');
  await ctx.queues.media.add('scan', { tenantId: a.tenantId, assetId: id }, { jobId: `scan-${id}` });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'media.upload',
    entityType: 'media_asset',
    entityId: id,
    ...a.meta,
    data: { mime: r.mime, bytes: Number(r.bytes) },
  });
  return { id, scanStatus: 'pending' as const };
}

// ── Library ──────────────────────────────────────────────────────────────────────────────────────────────────────
export async function listMedia(
  ctx: AppContext,
  a: Actor,
  q: {
    view: View;
    folderId?: string | undefined;
    q?: string | undefined;
    tag?: string | undefined;
    cursor?: string | undefined;
    limit: number;
  },
) {
  const now = ctx.now();
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const where: Record<string, unknown> = {
      workspaceId: a.workspaceId,
      deletedAt: q.view === 'trash' ? { not: null } : null,
    };
    const kinds: Partial<Record<View, string>> = {
      images: 'image',
      videos: 'video',
      audio: 'audio',
      documents: 'document',
    };
    if (kinds[q.view]) where.kind = kinds[q.view];
    if (q.view === 'ai') where.aiGenerated = true;
    if (q.view === 'pending') where.scanStatus = { in: ['pending', 'infected', 'failed'] };
    else if (q.view !== 'trash') where.scanStatus = 'clean';
    if (q.view === 'expiring') where.rightsExpireAt = { not: null, lt: new Date(now.getTime() + 30 * DAY) };
    if (q.view === 'brand') {
      const kits = await tx.brandKit.findMany({
        where: { workspaceId: a.workspaceId, deletedAt: null },
        include: { assets: true },
      });
      where.id = { in: kits.flatMap((k) => k.assets.map((x) => x.mediaAssetId)) };
    }
    if (q.folderId) where.folderId = q.folderId;
    if (q.q)
      where.OR = [
        { originalName: { contains: q.q, mode: 'insensitive' } },
        { altText: { contains: q.q, mode: 'insensitive' } },
      ];
    if (q.tag) where.tags = { some: { tag: { name: q.tag } } };
    const rows = await tx.mediaAsset.findMany({
      where: where as never,
      include: { tags: { include: { tag: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, q.limit);
    const counts = await tx.mediaAsset.groupBy({
      by: ['kind'],
      where: { workspaceId: a.workspaceId, deletedAt: null, scanStatus: 'clean' },
      _count: { _all: true },
    });
    return {
      items: await Promise.all(page.map((r) => out(ctx, r, now))),
      nextCursor: rows.length > q.limit ? page.at(-1)!.id : null,
      counts: Object.fromEntries(counts.map((c) => [c.kind, c._count._all])),
    };
  });
}

export async function getMedia(ctx: AppContext, a: Actor, id: string) {
  return withTenant(ctx.db, a.tenantId, async (tx) => out(ctx, await find(tx, a, id), ctx.now()));
}

export interface MediaPatch {
  altText?: string | null | undefined;
  rights?: Rights | undefined;
  rightsExpireAt?: Date | null | undefined;
  folderId?: string | null | undefined;
  tags?: string[] | undefined;
}

export async function patchMedia(ctx: AppContext, a: Actor, id: string, p: MediaPatch) {
  const now = ctx.now();
  const r = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const cur = await find(tx, a, id);
    if (
      p.folderId &&
      !(await tx.folder.findFirst({ where: { id: p.folderId, workspaceId: a.workspaceId, deletedAt: null } }))
    )
      throw new AppError('validation_failed', 'unknown folder', { folderId: 'unknown' });
    const rights = p.rights ? { ...((cur.rights ?? {}) as Rights), ...p.rights } : undefined;
    await tx.mediaAsset.update({
      where: { id },
      data: {
        ...(p.altText !== undefined ? { altText: p.altText } : {}),
        ...(rights ? { rights: rights as object } : {}),
        ...(p.rightsExpireAt !== undefined ? { rightsExpireAt: p.rightsExpireAt } : {}),
        ...(p.folderId !== undefined ? { folderId: p.folderId } : {}),
      },
    });
    if (p.tags) {
      await tx.mediaAssetTag.deleteMany({ where: { mediaAssetId: id } });
      for (const name of [...new Set(p.tags.map((t) => t.trim()).filter(Boolean))]) {
        const tag = await tx.tag.upsert({
          where: { tenantId_name: { tenantId: a.tenantId, name } },
          update: {},
          create: { tenantId: a.tenantId, name, createdBy: a.userId },
        });
        await tx.mediaAssetTag.create({ data: { tenantId: a.tenantId, mediaAssetId: id, tagId: tag.id } });
      }
    }
    return find(tx, a, id);
  });
  if (p.rights || p.rightsExpireAt !== undefined)
    await audit(ctx.sysDb, ctx.log, {
      tenantId: a.tenantId,
      workspaceId: a.workspaceId,
      actorId: a.userId,
      actorType: 'user',
      action: 'media.rights_changed',
      entityType: 'media_asset',
      entityId: id,
      ...a.meta,
      data: {
        consent: p.rights?.consent,
        rightsExpireAt: p.rightsExpireAt?.toISOString() ?? p.rightsExpireAt,
      },
    });
  return out(ctx, r, now);
}

export async function trashMedia(ctx: AppContext, a: Actor, id: string, restore = false) {
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const r = await find(tx, a, id);
    if (restore ? !r.deletedAt : r.deletedAt) throw new AppError('conflict');
    await tx.mediaAsset.update({ where: { id }, data: { deletedAt: restore ? null : ctx.now() } });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: restore ? 'media.restore' : 'media.trash',
    entityType: 'media_asset',
    entityId: id,
    ...a.meta,
  });
}

/** Deletes a trashed file now (files and row). Assets still used by a brand kit must be removed from the kit first. */
export async function purgeMedia(ctx: AppContext, a: Actor, id: string) {
  const keys = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const r = await find(tx, a, id);
    if (!r.deletedAt) throw new AppError('conflict', 'move it to the trash first');
    if (await tx.brandAsset.findFirst({ where: { mediaAssetId: id } }))
      throw new AppError('conflict', 'used by a brand kit');
    await tx.mediaAsset.delete({ where: { id } });
    return [r.storageKey, r.thumbKey, r.quarantineKey];
  });
  for (const k of keys) if (k && !k.startsWith('demo/')) await ctx.storage.delete(k).catch(() => undefined);
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'media.purge',
    entityType: 'media_asset',
    entityId: id,
    ...a.meta,
  });
}

// ── Folders and tags ─────────────────────────────────────────────────────────────────────────────────────────────
export async function listFolders(ctx: AppContext, a: Actor) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const rows = await tx.folder.findMany({
      where: { workspaceId: a.workspaceId, deletedAt: null },
      orderBy: { name: 'asc' },
    });
    const counts = await tx.mediaAsset.groupBy({
      by: ['folderId'],
      where: { workspaceId: a.workspaceId, deletedAt: null, folderId: { not: null } },
      _count: { _all: true },
    });
    const n = new Map(counts.map((c) => [c.folderId, c._count._all]));
    return rows.map((f) => ({
      id: f.id,
      name: f.name,
      parentId: f.parentId,
      count: n.get(f.id) ?? 0,
      createdAt: f.createdAt,
    }));
  });
}

export async function saveFolder(
  ctx: AppContext,
  a: Actor,
  p: { name: string; parentId?: string | null | undefined },
  id?: string,
) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const clash = await tx.folder.findFirst({
      where: {
        workspaceId: a.workspaceId,
        name: p.name,
        parentId: p.parentId ?? null,
        deletedAt: null,
        ...(id ? { NOT: { id } } : {}),
      },
    });
    if (clash) throw new AppError('conflict', 'folder exists');
    if (id) {
      if (!(await tx.folder.findFirst({ where: { id, workspaceId: a.workspaceId, deletedAt: null } })))
        throw new AppError('not_found');
      const f = await tx.folder.update({ where: { id }, data: { name: p.name } });
      return { id: f.id, name: f.name };
    }
    const f = await tx.folder.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: a.workspaceId,
        name: p.name,
        parentId: p.parentId ?? null,
        createdBy: a.userId,
      },
    });
    return { id: f.id, name: f.name };
  });
}

/** Removes a folder; its files move to the top level (nothing is deleted). */
export async function deleteFolder(ctx: AppContext, a: Actor, id: string) {
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    if (!(await tx.folder.findFirst({ where: { id, workspaceId: a.workspaceId, deletedAt: null } })))
      throw new AppError('not_found');
    await tx.mediaAsset.updateMany({ where: { folderId: id }, data: { folderId: null } });
    await tx.folder.update({ where: { id }, data: { deletedAt: ctx.now() } });
  });
}

export async function listTags(ctx: AppContext, a: Actor) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const tags = await tx.tag.findMany({
      orderBy: { name: 'asc' },
      include: { _count: { select: { assets: true } } },
    });
    return tags.map((t) => ({ name: t.name, count: t._count.assets }));
  });
}
