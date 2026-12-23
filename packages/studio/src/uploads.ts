import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withTenant } from '@md/db';
import { MAX_BYTES, normaliseImage, probe, run, sniff, thumbnail, type MediaKind } from '@md/media';
import { emit } from '@md/publishing';
import type { StudioDeps } from './deps.js';

export const mediaKey = (tenantId: string, workspaceId: string, id: string, ext: string) =>
  `media/${tenantId}/${workspaceId}/${id}.${ext}`;
export const thumbKey = (tenantId: string, workspaceId: string, id: string) =>
  `thumbs/${tenantId}/${workspaceId}/${id}.webp`;
export const quarantineKey = (tenantId: string, id: string) => `quarantine/${tenantId}/${id}`;

/**
 * Media Library pipeline for one upload (worker, queue md-media):
 * 1. the object must exist in quarantine/ with the declared size;
 * 2. clamd scans the bytes before any parser sees them (fails closed: an unreachable scanner leaves the asset pending and the job retries);
 * 3. the real type is sniffed and must be an accepted type of the declared kind;
 * 4. images are normalised (orientation, metadata removed, SVG to PNG), videos remuxed without metadata;
 * 5. the clean file moves to media/, a thumbnail is made, and the quarantine object is deleted.
 * Infected or refused files are deleted from storage and marked; nobody can attach them.
 */
export async function processUpload(
  deps: StudioDeps,
  p: { tenantId: string; assetId: string },
): Promise<string> {
  const asset = await withTenant(deps.db, p.tenantId, (tx) =>
    tx.mediaAsset.findUnique({ where: { id: p.assetId } }),
  );
  if (!asset || asset.scanStatus !== 'pending' || !asset.quarantineKey) return 'skipped';
  const qk = asset.quarantineKey;
  const declared = Number(asset.bytes);
  const fail = async (status: 'infected' | 'failed', detail: string) => {
    await deps.storage.delete(qk).catch(() => undefined);
    await withTenant(deps.db, p.tenantId, (tx) =>
      tx.mediaAsset.update({
        where: { id: asset.id },
        data: { scanStatus: status, scanDetail: detail.slice(0, 300), quarantineKey: null },
      }),
    );
    deps.log.warn({ assetId: asset.id, status, detail }, 'upload refused');
    await emit(deps.redis, p.tenantId, {
      type: 'media.updated',
      workspaceId: asset.workspaceId,
      id: asset.id,
      status,
    });
    return status;
  };

  const head = await deps.storage.head(qk);
  if (!head) return fail('failed', 'upload not received');
  if (head.size !== declared)
    return fail('failed', `size ${head.size} differs from the declared ${declared}`);
  const kind = asset.kind as MediaKind;
  if (head.size > MAX_BYTES[kind]) return fail('failed', 'file too large');

  const buf = await deps.storage.getBuffer(qk, MAX_BYTES[kind]);
  // Every received file is scanned before anything parses it. Throws when clamd is unreachable: BullMQ retries and
  // the asset stays pending (never used unscanned).
  const scan = await deps.scanner.scan(buf);
  if (!scan.clean) return fail('infected', scan.detail ?? 'malware found');

  const real = await sniff(buf.subarray(0, 8192));
  if (!real || real.kind !== kind) return fail('failed', `not an accepted ${kind} file`);

  let body = buf;
  let mime = real.mime;
  let ext = real.ext;
  let width: number | null = null;
  let height: number | null = null;
  let durationMs: number | null = null;
  let thumb: Buffer | null = null;

  if (kind === 'image') {
    const n = await normaliseImage(buf, real.mime);
    body = n.buffer;
    mime = n.mime;
    ext = n.ext;
    width = n.width;
    height = n.height;
    thumb = await thumbnail(body);
  } else if (kind === 'video' || kind === 'audio') {
    const dir = await mkdtemp(join(tmpdir(), 'md-up-'));
    try {
      const src = join(dir, `src.${real.ext}`);
      const out = join(dir, `out.${real.ext}`);
      await writeFile(src, buf);
      const pr = await probe(src);
      if ((kind === 'video' && !pr.hasVideo) || (kind === 'audio' && !pr.hasAudio))
        return fail('failed', `no ${kind} stream`);
      // Remux without metadata (location, device) and with the index at the front for streaming.
      await run(
        'ffmpeg',
        [
          '-v',
          'error',
          '-y',
          '-i',
          src,
          '-map',
          '0',
          '-map_metadata',
          '-1',
          '-c',
          'copy',
          ...(real.ext === 'mp4' || real.ext === 'mov' || real.ext === 'm4a'
            ? ['-movflags', '+faststart']
            : []),
          out,
        ],
        {
          timeoutMs: 300_000,
        },
      );
      body = await readFile(out);
      width = pr.width;
      height = pr.height;
      durationMs = pr.durationMs;
      if (kind === 'video') {
        const t = Math.min(1, (pr.durationMs ?? 0) / 2000);
        const frame = await run(
          'ffmpeg',
          [
            '-v',
            'error',
            '-ss',
            String(t),
            '-i',
            out,
            '-frames:v',
            '1',
            '-f',
            'image2pipe',
            '-vcodec',
            'png',
            '-',
          ],
          { timeoutMs: 60_000 },
        );
        thumb = await thumbnail(frame.stdout);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  const key = mediaKey(p.tenantId, asset.workspaceId, asset.id, ext);
  await deps.storage.put(key, body, mime);
  let tk: string | null = null;
  if (thumb) {
    tk = thumbKey(p.tenantId, asset.workspaceId, asset.id);
    await deps.storage.put(tk, thumb, 'image/webp');
  }
  await withTenant(deps.db, p.tenantId, (tx) =>
    tx.mediaAsset.update({
      where: { id: asset.id },
      data: {
        scanStatus: 'clean',
        scanDetail: null,
        storageKey: key,
        quarantineKey: null,
        thumbKey: tk,
        mime,
        bytes: BigInt(body.length),
        width,
        height,
        durationMs,
        checksum: createHash('sha256').update(body).digest('hex'),
      },
    }),
  );
  await deps.storage.delete(qk).catch(() => undefined);
  await emit(deps.redis, p.tenantId, {
    type: 'media.updated',
    workspaceId: asset.workspaceId,
    id: asset.id,
    status: 'clean',
  });
  return 'clean';
}
