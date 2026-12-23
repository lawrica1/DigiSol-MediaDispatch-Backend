/**
 * Publishing core end to end through the HTTP API, against Postgres with RLS and the in-process sandbox
 * platforms (CONNECTORS_MODE=sandbox). The worker step is run directly with the same executor the worker uses.
 */
import { createHmac } from 'node:crypto';
import { request as httpRequest, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryMedia } from '@md/connectors/testing';
import { runPublishJob, type ExecutorDeps } from '@md/publishing';
import { createApp } from '../src/app.js';
import { Browser, closeHarness, harness, signIn, type Harness } from './helpers.js';

const META_SECRET = 'meta-app-secret-for-tests';
const TG_SECRET = 'telegram-secret-for-tests';
let h: Harness;
let owner: Browser;
let deps: ExecutorDeps;
const ch: Record<string, string> = {};
let imageId: string;

type Post = {
  id: string;
  status: string;
  versions: {
    id: string;
    platform: string;
    status: string;
    body: string;
    issues: { code: string; severity: string; fix?: { id: string } }[];
    lastError: Record<string, unknown> | null;
    externalUrl: string | null;
  }[];
};

/** Runs every queued publish trigger that is due, like the worker would; repeats while new ones are due. */
async function work(maxRounds = 5): Promise<string[]> {
  const outcomes: string[] = [];
  for (let i = 0; i < maxRounds; i++) {
    const due = h.ctx.fakeQueues.publish.drain();
    if (!due.length) break;
    const later: typeof due = [];
    const now: typeof due = [];
    for (const j of due) {
      const at = Number(j.opts?.jobId?.split('-').at(-1));
      (Number.isFinite(at) && at > h.ctx.clock.now.getTime() + 2_000 ? later : now).push(j);
    }
    // in parallel, like the worker (concurrency > 1): exercises the roll-up lock on the master post
    outcomes.push(...(await Promise.all(now.map((j) => runPublishJob(deps, j.data)))));
    h.ctx.fakeQueues.publish.jobs.push(...later);
    if (later.length === due.length) break;
  }
  return outcomes;
}

async function connectOAuth(b: Browser, platform: string): Promise<string[]> {
  const start = await b.post('/api/channels/connect', { platform }).expect(200);
  const cb = new URL(start.body.url);
  expect(cb.pathname).toBe('/api/channels/callback');
  const back = await b.get(cb.pathname + cb.search).expect(303);
  const to = new URL(back.headers.location!);
  const pick = to.searchParams.get('pick');
  expect(pick, back.headers.location).toBeTruthy();
  const list = await b.get(`/api/channels/pick/${pick}`).expect(200);
  expect(list.body.platform).toBe(platform);
  const saved = await b
    .post(`/api/channels/pick/${pick}`, {
      indexes: list.body.accounts.map((a: { index: number }) => a.index),
    })
    .expect(201);
  return saved.body.channelIds;
}

beforeAll(async () => {
  h = await harness({
    CONNECTORS_MODE: 'sandbox',
    META_APP_SECRET: META_SECRET,
    META_WEBHOOK_VERIFY_TOKEN: 'verify-me',
    TELEGRAM_WEBHOOK_SECRET: TG_SECRET,
    MEDIA_PUBLIC_BASE_URL: 'https://media.example.test/demo-media/',
  });
  deps = {
    db: h.ctx.db,
    keys: h.ctx.keys,
    apps: h.ctx.apps,
    media: new MemoryMedia(),
    mediaBaseUrl: h.ctx.config.MEDIA_PUBLIC_BASE_URL,
    queues: h.ctx.fakeQueues as unknown as ExecutorDeps['queues'],
    redis: h.ctx.fakeRedis as unknown as ExecutorDeps['redis'],
    now: () => h.ctx.clock.now,
    log: h.ctx.log,
    random: () => 0.5,
  };
  owner = await signIn(h, 'owner@demo.example.com');
  owner.workspaceId = h.seed.workspaceIds.technology;
}, 180_000);
afterAll(async () => closeHarness(h));

describe('channels', () => {
  it('lists all 11 platforms as configured in sandbox mode', async () => {
    const r = await owner.get('/api/channels/platforms').expect(200);
    expect(r.body).toHaveLength(11);
    expect(r.body.every((p: { configured: boolean }) => p.configured)).toBe(true);
  });

  it('connects OAuth platforms through consent, callback and account choice', async () => {
    for (const p of ['facebook', 'linkedin', 'x', 'pinterest']) {
      const ids = await connectOAuth(owner, p);
      expect(ids.length).toBeGreaterThan(0);
      ch[p] = ids[0]!;
    }
    const list = await owner.get('/api/channels').expect(200);
    expect([...new Set(list.body.map((c: { platform: string }) => c.platform))].sort()).toEqual([
      'facebook',
      'linkedin',
      'pinterest',
      'x',
    ]);
    expect(list.body.every((c: { health: string }) => c.health === 'connected')).toBe(true);
    // tokens are never returned
    expect(JSON.stringify(list.body)).not.toMatch(/sbx-|access_token|refresh/i);
  });

  it('refuses a replayed state, a signed-out callback and another user’s pick', async () => {
    const start = await owner.post('/api/channels/connect', { platform: 'threads' }).expect(200);
    const cb = new URL(start.body.url);
    const first = await owner.get(cb.pathname + cb.search).expect(303);
    const again = await owner.get(cb.pathname + cb.search).expect(303);
    expect(again.headers.location).toMatch(/error=expired/);
    const anon = await new Browser(h.app).get(cb.pathname + cb.search).expect(303);
    expect(anon.headers.location).toMatch(/error=signed_out/);
    const pick = new URL(first.headers.location!).searchParams.get('pick')!;
    const admin = await signIn(h, 'admin@demo.example.com');
    admin.workspaceId = h.seed.workspaceIds.technology;
    await admin.get(`/api/channels/pick/${pick}`).expect(404);
  });

  it('connects Telegram manually and lists Pinterest boards', async () => {
    const r = await owner
      .post('/api/channels/manual', { platform: 'telegram', chat: '@digisol_demo' })
      .expect(201);
    ch.telegram = r.body.channelIds[0];
    const boards = await owner.get(`/api/channels/${ch.pinterest}/targets`).expect(200);
    expect(boards.body.length).toBeGreaterThan(0);
    await owner
      .put(`/api/channels/${ch.pinterest}/rules`, {
        boardId: boards.body[0].id,
        defaultHashtags: ['#DigiSol'],
      })
      .expect(204);
    const health = await owner.post(`/api/channels/${ch.facebook}/health`).expect(200);
    expect(health.body.health).toBe('connected');
  });

  it('keeps channels inside their workspace and role', async () => {
    owner.workspaceId = h.seed.workspaceIds['client-mboa-foods'];
    try {
      expect((await owner.get('/api/channels').expect(200)).body).toHaveLength(0);
      await owner.post(`/api/channels/${ch.facebook}/health`).expect(404);
    } finally {
      owner.workspaceId = h.seed.workspaceIds.technology;
    }
    const analyst = await signIn(h, 'analyst@demo.example.com');
    analyst.workspaceId = h.seed.workspaceIds.technology;
    await analyst.post('/api/channels/connect', { platform: 'facebook' }).expect(403);
    await owner.get('/api/channels').set('x-workspace-id', 'not-a-uuid').expect(422);
  });
});

describe('compose and publish', () => {
  it('offers the workspace’s clean media in the picker', async () => {
    const r = await owner.get('/api/media').expect(200);
    expect(r.body.length).toBe(3);
    imageId = r.body.find(
      (m: { mime: string; width: number }) => m.mime === 'image/jpeg' && m.width === 1200,
    ).id;
    expect(r.body[0].url).toMatch(/^https:\/\/media\.example\.test\/demo-media\//);
  });

  it('creates a post with one version per channel and runs Preflight', async () => {
    const r = await owner
      .post('/api/posts', {
        title: 'Websites that work on 3G',
        body: 'DigiSol Technology builds websites that load fast on 3G in Buea and beyond. Book a free audit this week.',
        link: 'https://digisol.example.com/audit',
        hashtags: ['#DigiSol', '#Buea'],
        mediaIds: [imageId],
        channelIds: [ch.facebook, ch.linkedin, ch.x, ch.telegram],
      })
      .expect(201);
    const p = r.body as Post;
    expect(p.status).toBe('draft');
    expect(p.versions.map((v) => v.platform)).toEqual(['facebook', 'linkedin', 'telegram', 'x']);
    expect(p.versions.every((v) => v.status === 'ready')).toBe(true);
    const pre = await owner.post(`/api/posts/${p.id}/preflight`, {}).expect(200);
    expect(Object.values(pre.body).every((x) => (x as { ok: boolean }).ok)).toBe(true);
  });

  it('publishes now to every channel and rolls the post up to published', async () => {
    const list = await owner.get('/api/posts').expect(200);
    const id = list.body[0].id;
    const r = await owner.post(`/api/posts/${id}/schedule`, {}).expect(200);
    expect(r.body.status).toBe('queued');
    expect(h.ctx.fakeQueues.publish.jobs).toHaveLength(4);
    const out = await work();
    expect(out.sort()).toEqual(['published', 'published', 'published', 'published']);
    const p = (await owner.get(`/api/posts/${id}`).expect(200)).body as Post;
    expect(p.status).toBe('published');
    expect(p.versions.every((v) => v.status === 'published' && v.externalUrl)).toBe(true);
    // live status notices went out for the workspace
    expect(h.ctx.fakeRedis.published.some((m) => m.message.includes(id))).toBe(true);
    const dash = await owner.get('/api/dashboard').expect(200);
    expect(dash.body.kpis.published7d).toBe(4);
    expect(dash.body.kpis.channels).toBe(6);
  });

  it('blocks a post that breaks a platform rule, then the one-click fix clears it', async () => {
    const long = `${'Fast websites for Cameroon businesses. '.repeat(10)}Book today.`;
    const r = await owner.post('/api/posts', { body: long, mediaIds: [], channelIds: [ch.x] }).expect(201);
    const v = (r.body as Post).versions[0]!;
    expect(v.status).toBe('blocked');
    const blocker = v.issues.find((i) => i.severity === 'blocker' && i.fix);
    expect(blocker?.fix?.id).toBe('truncate_body');
    const refused = await owner.post(`/api/posts/${r.body.id}/schedule`, {}).expect(422);
    expect(refused.body.error.fields[v.id]).toMatch(/length|too_long|body/);
    const fixed = await owner
      .post(`/api/posts/${r.body.id}/versions/${v.id}/fix`, { fix: 'truncate_body' })
      .expect(200);
    expect((fixed.body as Post).versions[0]!.status).toBe('ready');
    expect((fixed.body as Post).versions[0]!.body.length).toBeLessThanOrEqual(280);
  });

  it('partially publishes when one platform refuses, and Fix & retry completes it', async () => {
    const r = await owner
      .post('/api/posts', {
        body: 'Weekend promo for DigiSol websites. Ask us on WhatsApp.',
        mediaIds: [imageId],
        channelIds: [ch.facebook, ch.linkedin],
      })
      .expect(201);
    const p = r.body as Post;
    const li = p.versions.find((v) => v.platform === 'linkedin')!;
    await owner
      .patch(`/api/posts/${p.id}/versions/${li.id}`, {
        body: 'Weekend promo for DigiSol websites. [fail:validation]',
      })
      .expect(200);
    await owner.post(`/api/posts/${p.id}/schedule`, {}).expect(200);
    await work();
    let got = (await owner.get(`/api/posts/${p.id}`).expect(200)).body as Post;
    expect(got.status).toBe('partially_published');
    const failed = got.versions.find((v) => v.platform === 'linkedin')!;
    expect(failed.status).toBe('failed');
    expect(failed.lastError?.kind).toBe('validation');
    const dash = await owner.get('/api/dashboard').expect(200);
    expect(dash.body.failed.some((f: { versionId: string }) => f.versionId === failed.id)).toBe(true);

    await owner
      .patch(`/api/posts/${p.id}/versions/${failed.id}`, {
        body: 'Weekend promo for DigiSol websites. Ask us on WhatsApp.',
      })
      .expect(200);
    await owner.post(`/api/posts/${p.id}/versions/${failed.id}/retry`).expect(200);
    await work();
    got = (await owner.get(`/api/posts/${p.id}`).expect(200)).body as Post;
    expect(got.status).toBe('published');
  });

  it('retries a platform outage with backoff and publishes on the next attempt', async () => {
    const r = await owner
      .post('/api/posts', {
        body: 'Outage drill for Facebook [fail:once-outage]',
        mediaIds: [],
        channelIds: [ch.facebook],
      })
      .expect(201);
    await owner.post(`/api/posts/${r.body.id}/schedule`, {}).expect(200);
    const first = await work();
    expect(first).toEqual(['retry_scheduled']);
    h.ctx.clock.now = new Date(h.ctx.clock.now.getTime() + 60 * 60 * 1000);
    expect(await work()).toEqual(['published']);
    const got = (await owner.get(`/api/posts/${r.body.id}`).expect(200)).body as Post;
    expect(got.status).toBe('published');
  });

  it('holds an ambiguous X attempt for a person to confirm instead of posting twice', async () => {
    const r = await owner
      .post('/api/posts', { body: 'Held drill for X [fail:network]', mediaIds: [], channelIds: [ch.x] })
      .expect(201);
    const v = (r.body as Post).versions[0]!;
    await owner.post(`/api/posts/${r.body.id}/schedule`, {}).expect(200);
    // the connection dropped after sending: retry once to look again, and X has no lookup, so hold
    expect(await work()).toEqual(['retry_scheduled']);
    h.ctx.clock.now = new Date(h.ctx.clock.now.getTime() + 60 * 60 * 1000);
    expect(await work()).toEqual(['held']);
    let got = (await owner.get(`/api/posts/${r.body.id}`).expect(200)).body as Post;
    expect(got.versions[0]!.status).toBe('failed');
    expect(got.versions[0]!.lastError?.code).toBe('needs_confirmation');
    await owner
      .post(`/api/posts/${r.body.id}/versions/${v.id}/resolve`, { wentOut: true, url: 'http://x.com/a' })
      .expect(422);
    await owner
      .post(`/api/posts/${r.body.id}/versions/${v.id}/resolve`, {
        wentOut: true,
        url: 'https://x.com/digisol/status/1',
      })
      .expect(200);
    got = (await owner.get(`/api/posts/${r.body.id}`).expect(200)).body as Post;
    expect(got.versions[0]!.status).toBe('published');
    expect(got.status).toBe('published');
    expect(h.ctx.fakeQueues.publish.jobs).toHaveLength(0);
  });

  it('stops a version whose photo lost its usage rights after scheduling', async () => {
    const r = await owner
      .post('/api/posts', { body: 'Rights drill', mediaIds: [imageId], channelIds: [ch.telegram] })
      .expect(201);
    await owner.post(`/api/posts/${r.body.id}/schedule`, {}).expect(200);
    await h.ctx.sysDb.mediaAsset.update({
      where: { id: imageId },
      data: { rightsExpireAt: new Date(h.ctx.clock.now.getTime() - 60_000) },
    });
    try {
      await work();
      const p = (await owner.get(`/api/posts/${r.body.id}`).expect(200)).body as Post;
      expect(p.versions[0]!.status).toMatch(/failed/);
      expect(p.versions[0]!.lastError).toMatchObject({ code: 'media_unusable' });
      const pre = await owner.post(`/api/posts/${r.body.id}/preflight`, {}).expect(200);
      const issues = (Object.values(pre.body)[0] as { issues: { code: string }[] }).issues;
      expect(issues.map((i) => i.code)).toContain('media_unusable');
    } finally {
      await h.ctx.sysDb.mediaAsset.update({ where: { id: imageId }, data: { rightsExpireAt: null } });
    }
  });

  it('schedules for later and unschedules back to draft', async () => {
    const r = await owner
      .post('/api/posts', {
        body: 'Friday reminder: free website audits in Buea.',
        mediaIds: [],
        channelIds: [ch.telegram],
      })
      .expect(201);
    const runAt = new Date(h.ctx.clock.now.getTime() + 3 * 86_400_000).toISOString();
    const s = await owner
      .post(`/api/posts/${r.body.id}/schedule`, { runAt, timezone: 'Africa/Douala' })
      .expect(200);
    expect(s.body.status).toBe('scheduled');
    expect(await work()).toEqual([]); // not due yet
    await owner
      .put(`/api/posts/${r.body.id}`, { body: 'edit', mediaIds: [], channelIds: [ch.telegram] })
      .expect(409);
    const u = await owner.post(`/api/posts/${r.body.id}/unschedule`).expect(200);
    expect(u.body.status).toBe('draft');
    h.ctx.fakeQueues.publish.drain();
    await owner.delete(`/api/posts/${r.body.id}`).expect(204);
    await owner.get(`/api/posts/${r.body.id}`).expect(404);
  });

  it('hides posts from other workspaces', async () => {
    const list = await owner.get('/api/posts').expect(200);
    owner.workspaceId = h.seed.workspaceIds['client-mboa-foods'];
    try {
      await owner.get(`/api/posts/${list.body[0].id}`).expect(404);
      expect((await owner.get('/api/posts').expect(200)).body).toHaveLength(0);
    } finally {
      owner.workspaceId = h.seed.workspaceIds.technology;
    }
  });
});

describe('webhooks', () => {
  const metaBody = JSON.stringify({
    object: 'page',
    entry: [{ id: 'pg-mboa-1', time: 1796810340, changes: [{ field: 'permissions' }] }],
  });
  const sign = (b: string) => `sha256=${createHmac('sha256', META_SECRET).update(b).digest('hex')}`;

  it('answers the Meta verification handshake only with the right token', async () => {
    const ok = await new Browser(h.app)
      .get('/api/webhooks/meta?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=12345')
      .expect(200);
    expect(ok.text).toBe('12345');
    await new Browser(h.app)
      .get('/api/webhooks/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1')
      .expect(403);
  });

  it('refuses unsigned Meta events and stores a signed one exactly once', async () => {
    const agent = new Browser(h.app).agent;
    await agent.post('/api/webhooks/meta').set('content-type', 'application/json').send(metaBody).expect(401);
    await agent
      .post('/api/webhooks/meta')
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', 'sha256=00')
      .send(metaBody)
      .expect(401);
    for (let i = 0; i < 2; i++) {
      await agent
        .post('/api/webhooks/meta')
        .set('content-type', 'application/json')
        .set('x-hub-signature-256', sign(metaBody))
        .send(metaBody)
        .expect(200);
    }
    expect(h.ctx.fakeQueues.webhooks.jobs).toHaveLength(1);
    const rows = await h.ctx.sysDb.$queryRaw<
      { n: bigint }[]
    >`SELECT count(*) AS n FROM webhooks_in WHERE provider = 'meta'`;
    expect(Number(rows[0]!.n)).toBe(1);
  });

  it('checks the Telegram secret header', async () => {
    const agent = new Browser(h.app).agent;
    const body = JSON.stringify({ update_id: 42, my_chat_member: { chat: { id: -100123 } } });
    await agent.post('/api/webhooks/telegram').set('content-type', 'application/json').send(body).expect(401);
    await agent
      .post('/api/webhooks/telegram')
      .set('content-type', 'application/json')
      .set('x-telegram-bot-api-secret-token', TG_SECRET)
      .send(body)
      .expect(200);
  });
});

describe('live status', () => {
  let server: Server;
  beforeAll(async () => {
    server = createApp(h.ctx).listen(0);
    await new Promise((r) => server.once('listening', r));
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('streams notices for the chosen workspace only', async () => {
    const port = (server.address() as { port: number }).port;
    const cookies = owner.cookieHeader();
    const ws = h.seed.workspaceIds.technology!;
    const got = await new Promise<string>((resolve, reject) => {
      const req = httpRequest(
        {
          port,
          path: `/api/events?workspace=${ws}`,
          headers: { cookie: cookies, accept: 'text/event-stream' },
        },
        (res) => {
          if (res.statusCode !== 200) return reject(new Error(`status ${res.statusCode}`));
          let buf = '';
          res.on('data', (d: Buffer) => {
            buf += d.toString();
            if (buf.includes('event: post.updated')) {
              req.destroy();
              resolve(buf);
            }
          });
          setTimeout(() => {
            void h.ctx.fakeRedis.publish(
              `md:events:${h.seed.tenantId}`,
              JSON.stringify({
                type: 'post.updated',
                workspaceId: h.seed.workspaceIds['client-mboa-foods'],
                id: 'other-ws',
              }),
            );
            void h.ctx.fakeRedis.publish(
              `md:events:${h.seed.tenantId}`,
              JSON.stringify({ type: 'post.updated', workspaceId: ws, id: 'mine', status: 'published' }),
            );
          }, 100);
        },
      );
      req.on('error', (e) => (e.message.includes('aborted') ? undefined : reject(e)));
      req.end();
    });
    expect(got).toContain('"id":"mine"');
    expect(got).not.toContain('other-ws');
  });

  it('refuses a stream without a session or workspace', async () => {
    await new Browser(h.app).get(`/api/events?workspace=${h.seed.workspaceIds.technology}`).expect(401);
    await owner.get('/api/events').expect(422);
  });
});
