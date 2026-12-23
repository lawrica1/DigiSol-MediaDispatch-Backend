/**
 * Studio jobs against real services: Postgres (RLS), SeaweedFS (S3 API, stands in for R2), ClamAV clamd, headless
 * Chromium and FFmpeg. Covers upload scanning and promotion, Export & Resize with all three low-bandwidth presets and
 * the pack, Brand Check blocking, AI images with Content Credentials and the budget ledger, and Video Studio scenes
 * and render.
 */
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { strFromU8, unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { library, newDocument } from '@md/creative-library';
import { createDb, withTenant, type Db } from '@md/db';
import { createTestDatabase, type TestDatabase } from '@md/db/testing';
import { seed, type SeedResult } from '@md/db/seed';
import { ClamdScanner, ContentCredentials, S3Storage } from '@md/media';
import { readSourceType } from '@md/media';
import {
  FrameRenderer,
  quarantineKey,
  runMediaJob,
  runRenderJob,
  storyboard,
  Brief,
  VideoSettings,
  type StudioDeps,
} from '../src/index.js';

const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
const silent = { info() {}, warn() {}, error() {} };
let tdb: TestDatabase;
let db: Db;
let sysDb: Db;
let s: SeedResult;
let deps: StudioDeps;
let renderer: FrameRenderer;
let ws: string;
let photoId: string;
const storage = new S3Storage({
  endpoint: process.env.TEST_S3_ENDPOINT ?? 'http://localhost:8333',
  bucket: process.env.TEST_S3_BUCKET ?? 'md-test',
  accessKeyId: process.env.TEST_S3_ACCESS_KEY ?? 'mddevaccess',
  secretAccessKey: process.env.TEST_S3_SECRET_KEY ?? 'mddevsecret-not-for-production',
});

async function upload(name: string, kind: 'image' | 'video', mime: string, body: Buffer) {
  const id = await withTenant(db, s.tenantId, async (tx) => {
    const a = await tx.mediaAsset.create({
      data: {
        tenantId: s.tenantId,
        workspaceId: ws,
        kind,
        mime,
        bytes: BigInt(body.length),
        storageKey: `pending/${randomUUID()}`,
        checksum: '-',
        originalName: name,
        rights: { consent: true },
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
const asset = (id: string) =>
  withTenant(db, s.tenantId, (tx) => tx.mediaAsset.findUniqueOrThrow({ where: { id } }));
async function renderJob(kind: string, request: object, link: { designId?: string; videoId?: string } = {}) {
  const j = await withTenant(db, s.tenantId, (tx) =>
    tx.renderJob.create({ data: { tenantId: s.tenantId, workspaceId: ws, kind, request, ...link } }),
  );
  const status = await runRenderJob(deps, s.tenantId, j.id);
  const row = await withTenant(db, s.tenantId, (tx) =>
    tx.renderJob.findUniqueOrThrow({ where: { id: j.id } }),
  );
  return {
    status,
    row,
    outputs: row.outputs as {
      assetId: string;
      name: string;
      bytes: number;
      preset: string | null;
      ext: string;
      warning: string | null;
    }[],
  };
}

beforeAll(async () => {
  tdb = await createTestDatabase();
  sysDb = createDb({ url: tdb.systemUrl });
  s = await seed(sysDb, {});
  db = createDb({ url: tdb.appUrl });
  ws = s.workspaceIds.technology!;
  await storage.ensureBucket();
  renderer = await FrameRenderer.launch(process.env.PW_CHROMIUM_PATH);
  deps = {
    db,
    storage,
    scanner: new ClamdScanner(
      process.env.TEST_CLAMD_HOST ?? 'localhost',
      Number(process.env.TEST_CLAMD_PORT ?? 3310),
    ),
    log: silent,
    credentials: await ContentCredentials.development(),
    renderer: async () => renderer,
    usdToXaf: 600,
    tts: { sandbox: true },
  };
}, 240_000);

afterAll(async () => {
  await renderer?.close();
  await db?.$disconnect();
  await sysDb?.$disconnect();
  await tdb?.drop();
});

describe('Media Library uploads', () => {
  it('scans, strips metadata, normalises orientation, makes a thumbnail and leaves quarantine', async () => {
    const jpg = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#32a2db' } })
      .withMetadata({ orientation: 6 })
      .withExifMerge({ IFD0: { Artist: 'Field photographer', Copyright: 'DigiSol' } })
      .jpeg()
      .toBuffer();
    photoId = await upload('team.jpg', 'image', 'image/jpeg', jpg);
    expect(await runMediaJob(deps, s.tenantId, photoId)).toBe('clean');
    const a = await asset(photoId);
    expect(a.scanStatus).toBe('clean');
    expect([a.width, a.height]).toEqual([800, 1200]);
    expect(a.storageKey).toMatch(new RegExp(`^media/${s.tenantId}/${ws}/${photoId}\\.`));
    expect(await storage.head(quarantineKey(s.tenantId, photoId))).toBeNull();
    const meta = await sharp(await storage.getBuffer(a.storageKey, 10_000_000)).metadata();
    expect(meta.exif).toBeUndefined();
    expect(a.thumbKey && (await storage.head(a.thumbKey))).toBeTruthy();
    expect(await runMediaJob(deps, s.tenantId, photoId)).toBe('skipped');
  });
  it('refuses the EICAR test file as infected and deletes it', async () => {
    const id = await upload('invoice.png', 'image', 'image/png', Buffer.from(EICAR));
    expect(await runMediaJob(deps, s.tenantId, id)).toBe('infected');
    const a = await asset(id);
    expect(a.scanStatus).toBe('infected');
    expect(a.scanDetail).toBe('Eicar-Test-Signature');
    expect(await storage.head(quarantineKey(s.tenantId, id))).toBeNull();
  });
  it('refuses a file whose content is not the declared kind, or whose size differs', async () => {
    const html = await upload(
      'photo.png',
      'image',
      'image/png',
      Buffer.from('<html><script>alert(1)</script></html>'),
    );
    expect(await runMediaJob(deps, s.tenantId, html)).toBe('failed');
    const png = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#fff' } })
      .png()
      .toBuffer();
    const id = await upload('x.png', 'image', 'image/png', png);
    await withTenant(db, s.tenantId, (tx) =>
      tx.mediaAsset.update({ where: { id }, data: { bytes: BigInt(png.length + 5) } }),
    );
    expect(await runMediaJob(deps, s.tenantId, id)).toBe('failed');
    expect((await asset(id)).scanDetail).toMatch(/differs/);
  });
});

describe('Export & Resize', () => {
  let designId: string;
  beforeAll(async () => {
    const m = library().byId.get('TPL-GRP-A1-001')!;
    const doc = {
      ...newDocument(m, library().meta, { format: 'feed-4x5' }),
      photos: {} as Record<string, string>,
    };
    designId = await withTenant(
      db,
      s.tenantId,
      async (tx) =>
        (
          await tx.design.create({
            data: {
              tenantId: s.tenantId,
              workspaceId: ws,
              name: 'Solar survey',
              formatId: 'feed-4x5',
              templateCode: m.id,
              document: doc,
            },
          })
        ).id,
    );
  });
  const req = {
    formats: ['feed-4x5', 'video-9x16-30'],
    langs: ['en'],
    presets: ['standard', 'lite', 'ultra'],
    targetMb: null,
    campaign: 'Dry season 2027',
    pack: true,
    burnCaptions: true,
    music: 'calm',
  };

  it('blocks the whole export while the placeholder photo is still there', async () => {
    const r = await renderJob('design', req, { designId });
    expect(r.status).toBe('blocked');
    expect(
      (r.row.checks as { rule: string; blocks: boolean }[]).filter((c) => c.blocks).map((c) => c.rule),
    ).toContain('placeholder_block');
    expect(r.outputs).toEqual([]);
  });
  it('exports every size and preset to the campaign folder, with captions and a low-bandwidth pack', async () => {
    await withTenant(db, s.tenantId, async (tx) => {
      const d = await tx.design.findUniqueOrThrow({ where: { id: designId } });
      await tx.design.update({
        where: { id: designId },
        data: { document: { ...(d.document as object), photos: { photo_main: photoId } } },
      });
    });
    const r = await renderJob('design', req, { designId });
    expect(r.row.error).toBeNull();
    expect(r.status).toBe('done');
    const kinds = r.outputs.map((o) => `${o.ext}:${o.preset ?? '-'}`);
    for (const k of [
      'webp:standard',
      'webp:lite',
      'webp:ultra',
      'mp4:standard',
      'mp4:lite',
      'mp4:ultra',
      'srt:-',
      'zip:-',
    ])
      expect(
        kinds.some((x) => x.startsWith(k.split(':')[0]!) && x.endsWith(k.split(':')[1]!)),
        k,
      ).toBe(true);
    const img = (p: string) => r.outputs.find((o) => o.preset === p && o.name.includes('feed-4x5'))!;
    expect(img('ultra').bytes).toBeLessThanOrEqual(img('lite').bytes);
    expect(img('lite').bytes).toBeLessThanOrEqual(img('standard').bytes);
    // Phase 5 budgets for feed images: Lite 250 KB, Ultra-lite 120 KB.
    expect(img('lite').bytes).toBeLessThanOrEqual(250 * 1024);
    expect(img('ultra').bytes).toBeLessThanOrEqual(120 * 1024);
    const mp4 = (p: string) => r.outputs.find((o) => o.ext === 'mp4' && o.preset === p)!;
    expect(mp4('standard').bytes).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(mp4('ultra').bytes).toBeLessThan(mp4('standard').bytes);
    const zip = r.outputs.find((o) => o.ext === 'zip')!;
    const za = await asset(zip.assetId);
    const files = unzipSync(new Uint8Array(await storage.getBuffer(za.storageKey, 50_000_000)));
    expect(Object.keys(files).some((f) => f.endsWith('_ultra.mp4'))).toBe(true);
    expect(Object.keys(files).some((f) => f.endsWith('.srt'))).toBe(true);
    expect(strFromU8(files['CONTENTS.txt']!)).toContain('Campaign: Dry season 2027');
    const folder = await withTenant(db, s.tenantId, (tx) =>
      tx.folder.findFirst({ where: { workspaceId: ws, name: 'Dry season 2027' } }),
    );
    expect(folder).toBeTruthy();
    expect((await asset(zip.assetId)).folderId).toBe(folder!.id);
    const d = await withTenant(db, s.tenantId, (tx) =>
      tx.design.findUniqueOrThrow({ where: { id: designId } }),
    );
    expect(d.status).toBe('exported');
  }, 600_000);
  it('honours a target size for the video presets', async () => {
    const r = await renderJob(
      'design',
      { ...req, formats: ['video-9x16-30'], presets: ['lite'], targetMb: 1, pack: false },
      { designId },
    );
    expect(r.status).toBe('done');
    expect(r.outputs.find((o) => o.ext === 'mp4')!.bytes).toBeLessThanOrEqual(1024 * 1024);
  }, 300_000);
  it('blocks when a photo has lost its consent record', async () => {
    await withTenant(db, s.tenantId, (tx) =>
      tx.mediaAsset.update({ where: { id: photoId }, data: { rights: {} } }),
    );
    const r = await renderJob('design', { ...req, formats: ['feed-4x5'], pack: false }, { designId });
    expect(r.status).toBe('blocked');
    await withTenant(db, s.tenantId, (tx) =>
      tx.mediaAsset.update({ where: { id: photoId }, data: { rights: { consent: true } } }),
    );
  });
});

describe('AI Generate', () => {
  it('makes labelled images with Content Credentials and charges the ledger', async () => {
    const r = await renderJob('ai_image', {
      prompt: 'Solar panels on a Buea rooftop at dusk',
      provider: 'sandbox',
      aspect: '4:5',
      count: 2,
    });
    expect(r.status).toBe('done');
    expect(r.outputs).toHaveLength(2);
    const a = await asset(r.outputs[0]!.assetId);
    expect(a.aiGenerated).toBe(true);
    expect(a.c2pa).toBe(true);
    expect(await readSourceType(await storage.getBuffer(a.storageKey, 20_000_000), 'image/jpeg')).toBe(
      'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia',
    );
    const charges = await withTenant(db, s.tenantId, (tx) =>
      tx.generationCharge.findMany({ where: { workspaceId: ws, kind: 'image' } }),
    );
    expect(charges).toHaveLength(2);
    expect(charges.reduce((n, c) => n + c.costXaf, 0)).toBe(30);
  });
  it('refuses a provider that is not live yet, and works only within the budget', async () => {
    expect(
      (
        await renderJob('ai_image', {
          prompt: 'A clinic waiting room',
          provider: 'flux',
          aspect: '1:1',
          count: 1,
        })
      ).status,
    ).toBe('blocked');
    await withTenant(db, s.tenantId, (tx) =>
      tx.workspace.update({ where: { id: ws }, data: { videoBudgetXaf: 30 } }),
    );
    expect(
      (
        await renderJob('ai_image', {
          prompt: 'A clinic waiting room',
          provider: 'sandbox',
          aspect: '1:1',
          count: 1,
        })
      ).status,
    ).toBe('blocked');
    await withTenant(db, s.tenantId, (tx) =>
      tx.workspace.update({ where: { id: ws }, data: { videoBudgetXaf: 50_000 } }),
    );
  });
  it('fails closed without Content Credentials', async () => {
    const saved = deps.credentials;
    deps.credentials = null;
    try {
      expect(
        (
          await renderJob('ai_image', {
            prompt: 'A clinic waiting room',
            provider: 'sandbox',
            aspect: '1:1',
            count: 1,
          })
        ).status,
      ).toBe('blocked');
    } finally {
      deps.credentials = saved;
    }
  });
});

describe('Video Studio', () => {
  let videoId: string;
  beforeAll(async () => {
    const m = library().byId.get('TPL-GRP-A1-001')!;
    const brief = Brief.parse({ templateCode: m.id, lang: 'en', aspect: '9:16', seconds: 20 });
    const script = storyboard(m, brief);
    // One sandbox AI scene: charged, labelled, and the video is signed.
    script.scenes[1]!.provider = 'sandbox';
    const settings = VideoSettings.parse({
      voice: 'sandbox',
      music: 'calm',
      photos: { photo_main: photoId },
    });
    videoId = await withTenant(
      db,
      s.tenantId,
      async (tx) =>
        (
          await tx.videoProject.create({
            data: {
              tenantId: s.tenantId,
              workspaceId: ws,
              name: 'Solar survey video',
              brief,
              script,
              settings,
            },
          })
        ).id,
    );
  });
  it('generates scene previews, then renders the video with voice, music, captions and three presets', async () => {
    const sc = await renderJob('video', { mode: 'scenes' }, { videoId });
    expect(sc.row.error).toBeNull();
    expect(sc.status).toBe('done');
    const v1 = await withTenant(db, s.tenantId, (tx) =>
      tx.videoProject.findUniqueOrThrow({ where: { id: videoId } }),
    );
    const scenes = (v1.script as { scenes: { clipKey: string | null }[] }).scenes;
    expect(scenes.every((x) => x.clipKey)).toBe(true);
    const r = await renderJob(
      'video',
      { mode: 'render', presets: ['standard', 'lite', 'ultra'], targetMb: null, campaign: 'Dry season 2027' },
      { videoId },
    );
    expect(r.row.error).toBeNull();
    expect(r.status).toBe('done');
    const mp4s = r.outputs.filter((o) => o.ext === 'mp4');
    expect(mp4s).toHaveLength(3);
    expect(r.outputs.some((o) => o.ext === 'srt')).toBe(true);
    const a = await asset(mp4s[0]!.assetId);
    expect(a.aiGenerated).toBe(true);
    expect(a.c2pa).toBe(true);
    const charges = await withTenant(db, s.tenantId, (tx) =>
      tx.generationCharge.findMany({ where: { videoId } }),
    );
    // The AI scene was generated once (scene previews) and reused by the render.
    expect(charges.filter((c) => c.kind === 'scene')).toHaveLength(1);
  }, 900_000);
  it('blocks a video whose end card was removed', async () => {
    await withTenant(db, s.tenantId, async (tx) => {
      const v = await tx.videoProject.findUniqueOrThrow({ where: { id: videoId } });
      const sc = (v.script as { scenes: unknown[] }).scenes;
      await tx.videoProject.update({ where: { id: videoId }, data: { script: { scenes: sc.slice(0, -1) } } });
    });
    const r = await renderJob(
      'video',
      { mode: 'render', presets: ['lite'], targetMb: null, campaign: 'X' },
      { videoId },
    );
    expect(r.status).toBe('blocked');
  });
});
