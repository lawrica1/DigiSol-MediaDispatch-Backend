/**
 * Creative Studio, Media Library, Brand Kits and Video Studio through the HTTP API, against Postgres with RLS.
 * Storage is in memory; the worker's scan step runs directly with the studio job the worker uses.
 */
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeScanner } from '@md/media';
import { runMediaJob, type StudioDeps } from '@md/studio';
import { closeHarness, harness, signIn, type Browser, type Harness } from './helpers.js';

let h: Harness;
let owner: Browser;
let deps: StudioDeps;
const silent = { info() {}, warn() {}, error() {} };

async function upload(b: Browser, name: string, mime: string, body: Buffer): Promise<string> {
  const s = await b.post('/api/media/uploads', { name, mime, bytes: body.length }).expect(201);
  const key = new URL(s.body.uploadUrl).pathname.slice(1);
  await h.ctx.storage.put(key, body, mime);
  await b.post(`/api/media/uploads/${s.body.id}/complete`).expect(202);
  const job = h.ctx.fakeQueues.media.drain().at(-1)!;
  await runMediaJob(deps, job.data.tenantId, job.data.assetId);
  return s.body.id;
}
const png = (w = 600, h2 = 400) =>
  sharp({ create: { width: w, height: h2, channels: 3, background: '#32a2db' } })
    .png()
    .toBuffer();

beforeAll(async () => {
  h = await harness({});
  deps = {
    db: h.ctx.db,
    storage: h.ctx.storage,
    scanner: new FakeScanner(),
    log: silent,
    credentials: null,
    renderer: () => Promise.reject(new Error('no renderer')),
    usdToXaf: 600,
    tts: { sandbox: false },
  };
  owner = await signIn(h, 'owner@demo.example.com');
  owner.workspaceId = h.seed.workspaceIds.technology;
}, 180_000);
afterAll(async () => closeHarness(h));

describe('template library', () => {
  it('shows DigiSol masters in internal workspaces and Ad Studio masters in client workspaces', async () => {
    const m = await owner.get('/api/studio/meta').expect(200);
    expect(m.body.kind).toBe('internal');
    expect(m.body.total).toBe(190);
    expect(m.body.presets).toEqual(['standard', 'lite', 'ultra']);
    const t = await owner.get('/api/studio/templates?limit=240').expect(200);
    expect(t.body.total).toBe(190);
    expect(t.body.items.every((x: { kit: boolean }) => !x.kit)).toBe(true);
    const f = await owner.get('/api/studio/templates?act=A1&lang=pcm&q=solar').expect(200);
    expect(
      f.body.items.every((x: { act: string; langs: string[] }) => x.act === 'A1' && x.langs.includes('pcm')),
    ).toBe(true);
    const detail = await owner.get('/api/studio/templates/TPL-GRP-A1-001').expect(200);
    expect(detail.body.master.locked.length).toBeGreaterThan(0);
    expect(detail.body.formats.length).toBe(detail.body.master.formats.length);
    await owner.get('/api/studio/templates/TPL-ADS-A1-001').expect(403);

    owner.workspaceId = h.seed.workspaceIds['client-mboa-foods'];
    try {
      const c = await owner.get('/api/studio/templates?limit=240').expect(200);
      expect(c.body.total).toBe(30);
      expect(c.body.items.every((x: { kit: boolean }) => x.kit)).toBe(true);
      await owner.get('/api/studio/templates/TPL-GRP-A1-001').expect(403);
    } finally {
      owner.workspaceId = h.seed.workspaceIds.technology;
    }
  });
});

describe('media library', () => {
  let photo: string;
  it('uploads through a presigned PUT, scans, and lists the clean file', async () => {
    await owner
      .post('/api/media/uploads', { name: 'x.exe', mime: 'application/x-msdownload', bytes: 10 })
      .expect(422);
    await owner
      .post('/api/media/uploads', { name: 'big.jpg', mime: 'image/jpeg', bytes: 26 * 1024 * 1024 })
      .expect(422);
    const early = await owner
      .post('/api/media/uploads', { name: 'a.png', mime: 'image/png', bytes: 10 })
      .expect(201);
    await owner.post(`/api/media/uploads/${early.body.id}/complete`).expect(409);
    photo = await upload(owner, 'Team at Bokwaongo.png', 'image/png', await png());
    const lib = await owner.get('/api/media/library?view=images').expect(200);
    const item = lib.body.items.find((x: { id: string }) => x.id === photo);
    expect(item).toMatchObject({
      scanStatus: 'clean',
      name: 'Team at Bokwaongo.png',
      width: 600,
      height: 400,
    });
    expect(item.url).toMatch(/^https:\/\/storage\.test\/media\//);
    const pending = await owner.get('/api/media/library?view=pending').expect(200);
    expect(pending.body.items.some((x: { id: string }) => x.id === early.body.id)).toBe(true);
  });
  it('refuses an infected upload', async () => {
    const s = await owner
      .post('/api/media/uploads', { name: 'cv.pdf', mime: 'application/pdf', bytes: 68 })
      .expect(201);
    await h.ctx.storage.put(
      new URL(s.body.uploadUrl).pathname.slice(1),
      Buffer.from('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'),
      'application/pdf',
    );
    await owner.post(`/api/media/uploads/${s.body.id}/complete`).expect(202);
    const j = h.ctx.fakeQueues.media.drain().at(-1)!;
    expect(await runMediaJob(deps, j.data.tenantId, j.data.assetId)).toBe('infected');
    const m = await owner.get(`/api/media/library/${s.body.id}`).expect(200);
    expect(m.body).toMatchObject({ scanStatus: 'infected', url: null, usable: false });
  });
  it('records rights, consent, tags and folders; shows expiring files', async () => {
    const folder = await owner.post('/api/media/folders', { name: 'Dry season 2027' }).expect(201);
    await owner.post('/api/media/folders', { name: 'Dry season 2027' }).expect(409);
    const soon = new Date(h.ctx.clock.now.getTime() + 10 * 86_400_000).toISOString();
    const p = await owner.patch(`/api/media/library/${photo}`, {
      altText: 'Two technicians on a roof',
      rights: { consent: true, holder: 'DigiSol Group' },
      rightsExpireAt: soon,
      folderId: folder.body.id,
      tags: ['solar', 'team', 'solar'],
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body).toMatchObject({
      rights: { consent: true, holder: 'DigiSol Group' },
      folderId: folder.body.id,
      expiring: true,
      expired: false,
      usable: true,
    });
    expect(p.body.tags.sort()).toEqual(['solar', 'team']);
    const exp = await owner.get('/api/media/library?view=expiring').expect(200);
    expect(exp.body.items.map((x: { id: string }) => x.id)).toContain(photo);
    const folders = await owner.get('/api/media/folders').expect(200);
    expect(folders.body.find((f: { id: string }) => f.id === folder.body.id).count).toBe(1);
    expect((await owner.get('/api/media/tags').expect(200)).body).toContainEqual({ name: 'solar', count: 1 });
  });
  it('blocks a rights-expired file from Compose', async () => {
    const id = await upload(owner, 'old.png', 'image/png', await png(200, 200));
    await owner
      .patch(`/api/media/library/${id}`, {
        rightsExpireAt: new Date(h.ctx.clock.now.getTime() - 1000).toISOString(),
      })
      .expect(200);
    const r = await owner
      .post('/api/posts', { body: 'Old photo', mediaIds: [id], channelIds: [] })
      .expect(422);
    expect(r.body.error.fields.mediaIds).toBe('rights_expired');
    const picker = await owner.get('/api/media').expect(200);
    expect(picker.body.some((x: { id: string }) => x.id === id)).toBe(false);
  });
  it('trashes, restores and purges; roles without the permission cannot', async () => {
    const id = await upload(owner, 'tmp.png', 'image/png', await png(100, 100));
    const analyst = await signIn(h, 'analyst@demo.example.com');
    analyst.workspaceId = h.seed.workspaceIds.technology;
    await analyst.get('/api/media/library').expect(200);
    await analyst.post('/api/media/uploads', { name: 'a.png', mime: 'image/png', bytes: 10 }).expect(403);
    await analyst.post(`/api/media/library/${id}/trash`).expect(403);
    await owner.delete(`/api/media/library/${id}`).expect(409);
    await owner.post(`/api/media/library/${id}/trash`).expect(204);
    expect(
      (await owner.get('/api/media/library?view=trash').expect(200)).body.items.map(
        (x: { id: string }) => x.id,
      ),
    ).toContain(id);
    await owner.post(`/api/media/library/${id}/restore`).expect(204);
    await owner.post(`/api/media/library/${id}/trash`).expect(204);
    const key = (await h.ctx.db.mediaAsset.findMany({ where: { id } }).catch(() => [])) as {
      storageKey: string;
    }[];
    expect(key).toEqual([]); // md_app sees nothing without a tenant: RLS
    await owner.delete(`/api/media/library/${id}`).expect(204);
    await owner.get(`/api/media/library/${id}`).expect(404);
  });
  it('keeps workspaces apart', async () => {
    owner.workspaceId = h.seed.workspaceIds.renewable;
    try {
      await owner.get(`/api/media/library/${photo}`).expect(404);
    } finally {
      owner.workspaceId = h.seed.workspaceIds.technology;
    }
  });
});

describe('brand kits and designs', () => {
  let design: { id: string; version: number; document: Record<string, unknown> };
  let photo: string;
  beforeAll(async () => {
    photo = await upload(owner, 'install.png', 'image/png', await png(1200, 1500));
  });
  it('creates a brand kit, checks colour pairs and keeps one default', async () => {
    const k = await owner
      .post('/api/brand-kits', {
        name: 'Technology',
        colours: [
          { name: 'Navy', hex: '#3D3D7B', role: 'primary' },
          { name: 'White', hex: '#ffffff', role: 'background' },
          { name: 'Sky', hex: '#70c7e9', role: 'accent' },
        ],
        bannedWords: ['Cheap', 'cheap', ' guaranteed '],
      })
      .expect(201);
    // internal workspaces start with the seeded DigiSol Brand Atlas kit as default, so a new kit is not
    const seeded = await owner.get('/api/brand-kits').expect(200);
    expect(
      seeded.body.filter((x: { isDefault: boolean }) => x.isDefault).map((x: { name: string }) => x.name),
    ).toEqual(['DigiSol Brand Atlas v1.0']);
    expect(k.body.isDefault).toBe(false);
    expect(k.body.bannedWords).toEqual(['cheap', 'guaranteed']);
    const navyOnWhite = k.body.pairs.find(
      (p: { fg: string; bg: string }) => p.fg === 'Navy' && p.bg === 'White',
    );
    expect(navyOnWhite.aa).toBe(true);
    const skyOnWhite = k.body.pairs.find(
      (p: { fg: string; bg: string }) => p.fg === 'Sky' && p.bg === 'White',
    );
    expect(skyOnWhite.aa).toBe(false);
    const k2 = await owner.post('/api/brand-kits', { name: 'Events' }).expect(201);
    expect(k2.body.isDefault).toBe(false);
    await owner.post(`/api/brand-kits/${k2.body.id}/default`).expect(204);
    const all = await owner.get('/api/brand-kits').expect(200);
    expect(
      all.body.filter((x: { isDefault: boolean }) => x.isDefault).map((x: { id: string }) => x.id),
    ).toEqual([k2.body.id]);
    await owner.post(`/api/brand-kits/${k.body.id}/default`).expect(204);
    const withLogo = await owner
      .post(`/api/brand-kits/${k.body.id}/assets`, { mediaAssetId: photo, role: 'logo' })
      .expect(201);
    expect(withLogo.body.hasLogo).toBe(true);
    await owner
      .post(`/api/brand-kits/${k.body.id}/assets`, {
        mediaAssetId: '00000000-0000-7000-8000-000000000000',
        role: 'logo',
      })
      .expect(422);
  });
  it('creates a design from a template; locked parts and unknown sizes are refused', async () => {
    const d = await owner
      .post('/api/studio/designs', {
        templateCode: 'TPL-GRP-A1-001',
        format: 'feed-4x5',
        campaign: 'Dry season 2027',
      })
      .expect(201);
    design = d.body;
    expect(design.document).toMatchObject({
      template: 'TPL-GRP-A1-001',
      format: 'feed-4x5',
      lang: 'en',
      variant: 'light',
      fields: {},
    });
    await owner
      .put(`/api/studio/designs/${design.id}`, {
        version: 1,
        document: { ...design.document, fields: { eyebrow_locked_test: 'x', footer: 'Mine now' } },
      })
      .expect(422);
    await owner
      .put(`/api/studio/designs/${design.id}`, {
        version: 1,
        document: { ...design.document, format: 'iab-300x250' },
      })
      .expect(422);
    await owner
      .put(`/api/studio/designs/${design.id}`, {
        version: 1,
        document: { ...design.document, fields: { headline: 'x'.repeat(49) } },
      })
      .expect(422);
  });
  it('autosaves with versions, refuses stale saves and restores', async () => {
    const s1 = await owner
      .put(`/api/studio/designs/${design.id}`, {
        version: 1,
        document: { ...design.document, fields: { headline: 'Power that stays on' } },
      })
      .expect(200);
    expect(s1.body.version).toBe(2);
    await owner
      .put(`/api/studio/designs/${design.id}`, {
        version: 1,
        document: { ...design.document, fields: { headline: 'Stale' } },
      })
      .expect(409);
    const s2 = await owner
      .put(`/api/studio/designs/${design.id}`, {
        version: 2,
        document: { ...s1.body.document, fields: { headline: 'Second try' } },
      })
      .expect(200);
    const vs = await owner.get(`/api/studio/designs/${design.id}/versions`).expect(200);
    expect(vs.body.map((v: { version: number }) => v.version)).toEqual([3, 2, 1]);
    const back = await owner.post(`/api/studio/designs/${design.id}/versions/2/restore`).expect(200);
    expect(back.body.document.fields.headline).toBe('Power that stays on');
    expect(back.body.version).toBe(s2.body.version + 1);
    design = back.body;
  });
  it('Brand Check blocks the placeholder photo, missing consent and banned words; export stays blocked', async () => {
    const c1 = await owner.post(`/api/studio/designs/${design.id}/check`, {}).expect(200);
    expect(c1.body.blocked).toBe(true);
    expect(c1.body.checks.find((c: { rule: string }) => c.rule === 'placeholder_block').status).toBe(
      'blocking',
    );
    const ex = await owner
      .post(`/api/studio/designs/${design.id}/export`, {
        formats: ['feed-4x5'],
        langs: ['en'],
        presets: ['lite'],
        targetMb: null,
        campaign: 'Dry season 2027',
        pack: false,
      })
      .expect(202);
    expect(ex.body.status).toBe('blocked');
    expect(h.ctx.fakeQueues.render.jobs).toHaveLength(0);

    const d = await owner
      .put(`/api/studio/designs/${design.id}`, {
        version: design.version,
        document: {
          ...design.document,
          photos: { photo_main: photo },
          fields: { headline: 'Guaranteed power' },
        },
      })
      .expect(200);
    const c2 = await owner.post(`/api/studio/designs/${design.id}/check`, {}).expect(200);
    const rules = Object.fromEntries(
      c2.body.checks.map((c: { rule: string; status: string }) => [c.rule, c.status]),
    );
    expect(rules.placeholder_block).toBe('pass');
    expect(rules.consent).toBe('blocking');
    expect(rules.lexicon).toBe('fail');

    await owner.patch(`/api/media/library/${photo}`, { rights: { consent: true } }).expect(200);
    const d2 = await owner
      .put(`/api/studio/designs/${design.id}`, {
        version: d.body.version,
        document: { ...d.body.document, fields: { headline: 'Power that stays on' } },
      })
      .expect(200);
    const c3 = await owner
      .post(`/api/studio/designs/${design.id}/check`, { langs: ['en', 'fr'] })
      .expect(200);
    expect(c3.body.blocked).toBe(false);
    expect(c3.body.byLang.map((x: { lang: string }) => x.lang)).toEqual(['en', 'fr']);
    design = d2.body;
  });
  it('queues an export for sizes and languages of the template only', async () => {
    await owner
      .post(`/api/studio/designs/${design.id}/export`, {
        formats: ['iab-300x250'],
        langs: ['en'],
        presets: ['lite'],
        targetMb: null,
        campaign: 'C',
        pack: false,
      })
      .expect(422);
    const ex = await owner
      .post(`/api/studio/designs/${design.id}/export`, {
        formats: ['feed-4x5', 'story-9x16'],
        langs: ['en', 'fr'],
        presets: ['standard', 'lite', 'ultra'],
        targetMb: null,
        campaign: 'Dry season 2027',
        pack: true,
      })
      .expect(202);
    expect(ex.body.status).toBe('queued');
    const q = h.ctx.fakeQueues.render.drain();
    expect(q.map((j) => j.data.renderJobId)).toEqual([ex.body.jobId]);
    const r = await owner.get(`/api/studio/renders/${ex.body.jobId}`).expect(200);
    expect(r.body).toMatchObject({ kind: 'design', status: 'queued', designId: design.id, outputs: [] });
    expect((await owner.get(`/api/studio/renders?designId=${design.id}`).expect(200)).body).toHaveLength(1);
  });
  it('starts a campaign from a kit and keeps designs inside the workspace', async () => {
    const meta = await owner.get('/api/studio/meta').expect(200);
    const kit = meta.body.kits[0];
    const r = await owner
      .post(`/api/studio/kits/${kit.id}/use`, { campaign: 'Kit test', lang: 'fr' })
      .expect(201);
    expect(r.body.designs.length).toBeGreaterThan(0);
    owner.workspaceId = h.seed.workspaceIds.renewable;
    try {
      await owner.get(`/api/studio/designs/${design.id}`).expect(404);
    } finally {
      owner.workspaceId = h.seed.workspaceIds.technology;
    }
    const list = await owner.get('/api/studio/designs?q=Kit%20test').expect(200);
    expect(list.body.length).toBe(r.body.designs.length);
  });
});

describe('AI images and video studio', () => {
  it('prices AI images, refuses providers that are not live and spending over budget', async () => {
    const e = await owner
      .post('/api/studio/ai/images/estimate', { provider: 'sandbox', count: 4 })
      .expect(200);
    expect(e.body).toMatchObject({ xaf: 60, credits: 6 });
    expect(e.body.budget.ok).toBe(true);
    await owner
      .post('/api/studio/ai/images', {
        prompt: 'Solar panels on a roof',
        provider: 'flux',
        aspect: '1:1',
        count: 1,
      })
      .expect(422);
    const ok = await owner
      .post('/api/studio/ai/images', {
        prompt: 'Solar panels on a roof',
        provider: 'sandbox',
        aspect: '1:1',
        count: 1,
      })
      .expect(202);
    expect(h.ctx.fakeQueues.render.drain().map((j) => j.data.renderJobId)).toEqual([ok.body.jobId]);
    await h.ctx.sysDb.workspace.update({
      where: { id: h.seed.workspaceIds.technology! },
      data: { videoBudgetXaf: 10 },
    });
    await owner
      .post('/api/studio/ai/images', {
        prompt: 'Solar panels on a roof',
        provider: 'sandbox',
        aspect: '1:1',
        count: 1,
      })
      .expect(422);
    await h.ctx.sysDb.workspace.update({
      where: { id: h.seed.workspaceIds.technology! },
      data: { videoBudgetXaf: 50_000 },
    });
    const creator = await signIn(h, 'analyst@demo.example.com');
    creator.workspaceId = h.seed.workspaceIds.technology;
    await creator
      .post('/api/studio/ai/images', {
        prompt: 'Solar panels on a roof',
        provider: 'sandbox',
        aspect: '1:1',
        count: 1,
      })
      .expect(403);
  });
  it('builds a storyboard from the template, prices scenes and blocks providers that are not live', async () => {
    const v = await owner
      .post('/api/video/projects', {
        name: 'Solar survey',
        brief: { templateCode: 'TPL-GRP-A1-001', lang: 'en', aspect: '9:16', seconds: 30 },
      })
      .expect(201);
    expect(v.body.script.scenes[0].role).toBe('hook');
    expect(v.body.script.scenes.at(-1).role).toBe('cta');
    expect(v.body.estimate.total.xaf).toBe(0);
    expect(v.body.checks.find((c: { rule: string }) => c.rule === 'placeholder_block').status).toBe(
      'blocking',
    );
    const scenes = v.body.script.scenes.map((s: Record<string, unknown>, i: number) => ({
      ...s,
      provider: i === 1 ? 'seedance' : 'template',
      clipUrl: undefined,
    }));
    const p = await owner.patch(`/api/video/projects/${v.body.id}`, { script: { scenes } }).expect(200);
    expect(p.body.estimate.total.xaf).toBeGreaterThan(0);
    const blocked = await owner.post(`/api/video/projects/${v.body.id}/jobs`, { mode: 'scenes' }).expect(202);
    expect(blocked.body.status).toBe('blocked');
    const sandbox = scenes.map((s: Record<string, unknown>) => ({
      ...s,
      provider: s.provider === 'seedance' ? 'sandbox' : s.provider,
    }));
    await owner.patch(`/api/video/projects/${v.body.id}`, { script: { scenes: sandbox } }).expect(200);
    const go = await owner.post(`/api/video/projects/${v.body.id}/jobs`, { mode: 'scenes' }).expect(202);
    expect(go.body.status).toBe('queued');
    await owner.post(`/api/video/projects/${v.body.id}/jobs`, { mode: 'scenes' }).expect(409);
    await owner.patch(`/api/video/projects/${v.body.id}`, { name: 'x' }).expect(409);
    const render = await owner
      .post('/api/video/projects', {
        name: 'Render',
        brief: { templateCode: 'TPL-GRP-A1-001', lang: 'en', aspect: '16:9', seconds: 20 },
      })
      .expect(201);
    const r = await owner
      .post(`/api/video/projects/${render.body.id}/jobs`, {
        mode: 'render',
        presets: ['lite'],
        targetMb: null,
        campaign: 'X',
      })
      .expect(202);
    expect(r.body.status).toBe('blocked'); // placeholder photo
    expect(
      (await owner.get('/api/video/providers').expect(200)).body.scenes.find(
        (x: { id: string }) => x.id === 'seedance',
      ).live,
    ).toBe(false);
  });
});
