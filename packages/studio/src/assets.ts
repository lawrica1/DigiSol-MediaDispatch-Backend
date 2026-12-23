import { createHash } from 'node:crypto';
import { withTenant, type TenantTx } from '@md/db';
import sharp from 'sharp';
import type { PhotoFacts } from '@md/creative-library';
import type { StudioDeps } from './deps.js';

/** Facts Brand Check needs about the photos a design uses. */
export async function photoFacts(
  tx: TenantTx,
  workspaceId: string,
  ids: string[],
): Promise<Map<string, PhotoFacts>> {
  if (!ids.length) return new Map();
  const rows = await tx.mediaAsset.findMany({ where: { id: { in: ids }, workspaceId } });
  return new Map(
    rows.map((r) => {
      const rights = (r.rights ?? {}) as { consent?: boolean };
      return [
        r.id,
        {
          id: r.id,
          isPlaceholder: r.isPlaceholder,
          aiGenerated: r.aiGenerated,
          scanStatus: r.scanStatus,
          consent: typeof rights.consent === 'boolean' ? rights.consent : null,
          rightsExpireAt: r.rightsExpireAt,
          deleted: !!r.deletedAt,
        },
      ];
    }),
  );
}

/** A clean image from storage as a data: URL, scaled to at most `maxPx` on the long side (keeps renders light). */
export async function imageDataUrl(
  deps: Pick<StudioDeps, 'storage'>,
  key: string,
  maxPx = 2400,
  quality = 88,
): Promise<string> {
  const buf = await deps.storage.getBuffer(key, 30 * 1024 * 1024);
  const out = await sharp(buf, { limitInputPixels: 100_000_000 })
    .rotate()
    .resize({ width: maxPx, height: maxPx, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality, mozjpeg: true })
    .toBuffer();
  return `data:image/jpeg;base64,${out.toString('base64')}`;
}

export async function pngDataUrl(deps: Pick<StudioDeps, 'storage'>, key: string): Promise<string> {
  const buf = await deps.storage.getBuffer(key, 30 * 1024 * 1024);
  const out = await sharp(buf)
    .resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true })
    .png()
    .toBuffer();
  return `data:image/png;base64,${out.toString('base64')}`;
}

export async function campaignFolder(
  tx: TenantTx,
  tenantId: string,
  workspaceId: string,
  name: string,
  userId: string | null,
): Promise<string> {
  const clean = name.trim().slice(0, 120) || 'Exports';
  const found = await tx.folder.findFirst({
    where: { workspaceId, name: clean, parentId: null, deletedAt: null },
  });
  if (found) return found.id;
  const f = await tx.folder.create({ data: { tenantId, workspaceId, name: clean, createdBy: userId } });
  return f.id;
}

export interface NewAsset {
  kind: 'image' | 'video' | 'audio' | 'document';
  mime: string;
  body: Buffer;
  key: string;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  source: string;
  aiGenerated?: boolean;
  c2pa?: boolean;
  altText?: string | null;
  originalName: string;
  folderId?: string | null;
  designId?: string | null;
  thumbKey?: string | null;
  rights?: Record<string, unknown>;
}

/** Stores a file the system made itself (export, AI image, video render) and registers it in the Media Library. */
export async function storeGenerated(
  deps: Pick<StudioDeps, 'db' | 'storage'>,
  tenantId: string,
  workspaceId: string,
  userId: string | null,
  a: NewAsset,
): Promise<string> {
  await deps.storage.put(a.key, a.body, a.mime);
  const row = await withTenant(deps.db, tenantId, (tx) =>
    tx.mediaAsset.create({
      data: {
        tenantId,
        workspaceId,
        folderId: a.folderId ?? null,
        kind: a.kind,
        mime: a.mime,
        bytes: BigInt(a.body.length),
        width: a.width ?? null,
        height: a.height ?? null,
        durationMs: a.durationMs ?? null,
        storageKey: a.key,
        checksum: createHash('sha256').update(a.body).digest('hex'),
        scanStatus: 'clean',
        source: a.source,
        aiGenerated: a.aiGenerated ?? false,
        c2pa: a.c2pa ?? false,
        altText: a.altText ?? null,
        originalName: a.originalName,
        designId: a.designId ?? null,
        thumbKey: a.thumbKey ?? null,
        rights: (a.rights ?? {}) as object,
        createdBy: userId,
      },
    }),
  );
  return row.id;
}
