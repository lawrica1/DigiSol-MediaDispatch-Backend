/** Every connector end to end against the sandbox platforms: connect, adapt, validate, publish, resume. */
import { describe, expect, it } from 'vitest';
import { connector } from './registry.js';
import { MemoryMedia, TEST_APP } from './testing/fixture-fetch.js';
import { sandboxFetch } from './testing/sandbox.js';
import type {
  AdaptedPost,
  ChannelAuth,
  ConnectorContext,
  MasterInput,
  MediaItem,
  PlatformId,
  PublishResult,
} from './types.js';

const ctx: ConnectorContext = { fetch: sandboxFetch, app: TEST_APP, media: new MemoryMedia() };

const jpg: MediaItem = {
  id: 'i1',
  kind: 'image',
  mime: 'image/jpeg',
  bytes: 300_000,
  width: 1080,
  height: 1350,
  url: 'https://media.example.test/i1.jpg',
  altText: 'Ndolé plate',
};
const jpg2: MediaItem = { ...jpg, id: 'i2', url: 'https://media.example.test/i2.jpg' };
const mp4: MediaItem = {
  id: 'v1',
  kind: 'video',
  mime: 'video/mp4',
  bytes: 9_000_000,
  width: 1080,
  height: 1920,
  durationMs: 30_000,
  fps: 30,
  url: 'https://media.example.test/v1.mp4',
};

async function connect(p: PlatformId): Promise<ChannelAuth> {
  const c = connector(p);
  const accounts =
    c.connectFlow === 'manual'
      ? await c.connectManual!({ chat: '@mboafoods_demo' }, ctx)
      : await c.exchangeCode('code-1', 'verifier-1', ctx);
  expect(accounts.length).toBeGreaterThan(0);
  expect(accounts[0]!.auth.externalAccountId).toBeTruthy();
  expect(accounts[0]!.name).toBeTruthy();
  return accounts[accounts.length - 1]!.auth;
}

async function run(p: PlatformId, post: AdaptedPost, auth: ChannelAuth): Promise<PublishResult> {
  const c = connector(p);
  expect(c.validate(post).filter((i) => i.severity === 'blocker')).toEqual([]);
  let r = await c.publish(post, auth, ctx);
  for (let i = 0; r.status === 'processing' && i < 5; i++) r = await c.resume!(r.pending, auth, ctx, post);
  return r;
}

const master = (media: MediaItem[], o: Partial<MasterInput> = {}): MasterInput => ({
  body: 'Fresh ndolé every Friday at Mboa Foods, Buea. #ndole',
  hashtags: ['Buea'],
  media,
  ...o,
});

const CASES: { p: PlatformId; m: MasterInput; opts?: Record<string, unknown>; title?: string }[] = [
  { p: 'facebook', m: master([], { link: 'https://mboa.example/menu' }) },
  { p: 'facebook', m: master([jpg]) },
  { p: 'facebook', m: master([jpg, jpg2]) },
  { p: 'facebook', m: master([mp4]) },
  { p: 'facebook', m: master([{ ...mp4, width: 1920, height: 1080 }]) },
  { p: 'instagram', m: master([{ ...jpg }]) },
  { p: 'instagram', m: master([jpg, jpg2]) },
  { p: 'instagram', m: master([mp4]) },
  { p: 'instagram', m: master([jpg, { ...mp4, height: 1350 }]) },
  { p: 'threads', m: master([]) },
  { p: 'threads', m: master([jpg]) },
  { p: 'threads', m: master([jpg, jpg2]) },
  { p: 'threads', m: master([mp4]) },
  {
    p: 'whatsapp',
    m: master([jpg]),
    opts: {
      templateName: 'weekly_menu',
      language: 'en',
      recipients: ['237600000001', '237600000002'],
      bodyParams: ['Friday'],
    },
  },
  { p: 'whatsapp', m: master([jpg]), opts: { handoff: 'status' } },
  { p: 'x', m: master([]) },
  { p: 'x', m: master([jpg, jpg2]) },
  { p: 'x', m: master([{ ...mp4, width: 720, height: 1280 }]) },
  { p: 'linkedin', m: master([], { link: 'https://mboa.example/menu' }) },
  { p: 'linkedin', m: master([jpg]) },
  { p: 'linkedin', m: master([jpg, jpg2]) },
  { p: 'linkedin', m: master([mp4]) },
  {
    p: 'tiktok',
    m: master([mp4]),
    opts: {
      privacyLevel: 'PUBLIC_TO_EVERYONE',
      allowComment: true,
      allowDuet: false,
      allowStitch: false,
      consent: true,
    },
  },
  { p: 'tiktok', m: master([mp4]), opts: { mode: 'inbox' } },
  { p: 'youtube', m: master([mp4]), opts: { madeForKids: false, paidPlacement: false, privacy: 'public' } },
  { p: 'pinterest', m: master([jpg], { link: 'https://mboa.example/menu' }), opts: { boardId: 'board-1' } },
  { p: 'pinterest', m: master([mp4]), opts: { boardId: 'board-1' } },
  { p: 'telegram', m: master([]) },
  { p: 'telegram', m: master([jpg]) },
  { p: 'telegram', m: master([jpg, jpg2]) },
  { p: 'telegram', m: master([{ ...mp4, bytes: 30_000_000 }]) },
  { p: 'google_business', m: master([jpg], { link: 'https://mboa.example/menu' }), opts: { cta: 'ORDER' } },
  {
    p: 'google_business',
    m: master([jpg], { title: 'Friday tasting' }),
    opts: { topic: 'EVENT', startDate: '2026-12-11', endDate: '2026-12-11' },
  },
  {
    p: 'google_business',
    m: master([], { title: 'Two for one', link: 'https://mboa.example/offer' }),
    opts: {
      topic: 'OFFER',
      startDate: '2026-12-11',
      endDate: '2026-12-20',
      couponCode: 'MBOA2',
      terms: 'One per table',
      cta: 'CALL',
    },
  },
];

describe('sandbox end to end', () => {
  it.each(
    CASES.map((c, i) => [`${c.p} #${i} ${c.m.media.map((x) => x.kind).join('+') || 'text'}`, c] as const),
  )('%s', async (_n, c) => {
    const auth = await connect(c.p);
    const post = connector(c.p).adapt(c.m, c.opts ?? {});
    const r = await run(c.p, post, auth);
    if (r.status === 'handoff') {
      expect(r.instructions).toBe('whatsapp_status');
      return;
    }
    expect(r.status).toBe('published');
    if (r.status === 'published') expect(r.externalId).toBeTruthy();
  });

  it('health checks report connected for every platform', async () => {
    for (const c of CASES.filter((x, i, a) => a.findIndex((y) => y.p === x.p) === i)) {
      const auth = await connect(c.p);
      expect(await connector(c.p).health(auth, ctx)).toEqual({ health: 'connected' });
    }
  });

  it('refreshes tokens where the platform supports it', async () => {
    for (const p of ['x', 'threads', 'tiktok', 'youtube', 'google_business', 'pinterest'] as const) {
      const auth = await connect(p);
      const next = await connector(p).refresh!({ ...auth, refreshToken: auth.refreshToken ?? 'r' }, ctx);
      expect(next.accessToken).toBeTruthy();
      expect(next.externalAccountId).toBe(auth.externalAccountId);
    }
  });

  it('finds no existing post in an empty sandbox', async () => {
    for (const c of CASES.filter((x) => connector(x.p).findExisting)) {
      const auth = await connect(c.p);
      const post = connector(c.p).adapt(c.m, c.opts ?? {});
      expect(await connector(c.p).findExisting!(post, auth, new Date(Date.now() - 60_000), ctx)).toBeNull();
    }
  });

  it('lists Pinterest boards', async () => {
    const auth = await connect('pinterest');
    expect(await connector('pinterest').listTargets!(auth, ctx)).toEqual([
      { id: 'board-1', name: 'Recipes' },
      { id: 'board-2', name: 'Promotions' },
    ]);
  });

  it('injects failures for Fix & retry testing', async () => {
    const auth = await connect('facebook');
    const post = connector('facebook').adapt(master([], { body: 'Will fail [fail:validation]' }));
    await expect(connector('facebook').publish(post, auth, ctx)).rejects.toMatchObject({
      kind: 'validation',
      retryable: false,
    });
    const rate = connector('facebook').adapt(master([], { body: 'Slow down [fail:rate]' }));
    await expect(connector('facebook').publish(rate, auth, ctx)).rejects.toMatchObject({
      kind: 'rate_limit',
      retryable: true,
    });
    const once = connector('x').adapt(master([], { body: `Flaky ${Date.now()} [fail:once-outage]` }));
    const xa = await connect('x');
    await expect(connector('x').publish(once, xa, ctx)).rejects.toMatchObject({ kind: 'platform' });
    await expect(connector('x').publish(once, xa, ctx)).resolves.toMatchObject({ status: 'published' });
    const drop = connector('x').adapt(master([], { body: 'Dropped [fail:network]' }));
    await expect(connector('x').publish(drop, xa, ctx)).rejects.toMatchObject({
      kind: 'network',
      ambiguous: true,
    });
    const li = await connect('linkedin');
    const escaped = connector('linkedin').adapt(master([], { body: 'Escaped marker [fail:validation]' }));
    await expect(connector('linkedin').publish(escaped, li, ctx)).rejects.toMatchObject({
      kind: 'validation',
    });
  });
});

/**
 * Contract per connector (build plan 3.2): the same five outcomes for every platform, through each connector's own
 * error mapping. Text-only posts where the platform allows them, otherwise its first media case.
 */
describe('connector contract: success, rate limit, expired token, rejection, dropped connection', () => {
  const first = CASES.filter((c, i, a) => a.findIndex((y) => y.p === c.p) === i && c.p !== 'whatsapp');
  const withBody = (c: (typeof CASES)[number], marker: string) =>
    connector(c.p).adapt({ ...c.m, body: `${c.m.body} ${Date.now()} ${marker}` }, c.opts ?? {});
  it.each(first.map((c) => [c.p, c] as const))('%s', async (_p, c) => {
    const auth = await connect(c.p);
    const ok = await run(c.p, withBody(c, ''), auth);
    expect(['published', 'handoff']).toContain(ok.status);
    if (ok.status === 'handoff') return; // WhatsApp Status / Channels: no API call to fail
    const pub = (m: string) => connector(c.p).publish(withBody(c, m), auth, ctx);
    await expect(pub('[fail:rate]'), 'rate').rejects.toMatchObject({ kind: 'rate_limit', retryable: true });
    await expect(pub('[fail:auth]'), 'auth').rejects.toMatchObject({ kind: 'auth', retryable: false });
    await expect(pub('[fail:validation]'), 'validation').rejects.toMatchObject({ retryable: false });
    await expect(pub('[fail:outage]'), 'outage').rejects.toMatchObject({ retryable: true });
    await expect(pub('[fail:network]'), 'network').rejects.toMatchObject({
      kind: 'network',
      ambiguous: true,
      retryable: true,
    });
  });
});

describe('WhatsApp broadcast contract (template messages to opted-in recipients)', () => {
  const base = CASES.find((c) => c.p === 'whatsapp' && c.opts?.templateName)!;
  const post = (marker: string) =>
    connector('whatsapp').adapt(base.m, { ...base.opts, bodyParams: [`Friday ${Date.now()} ${marker}`] });
  it('pauses on a rate limit or outage and resumes at the same recipient', async () => {
    const auth = await connect('whatsapp');
    for (const m of ['[fail:rate]', '[fail:outage]']) {
      const r = await connector('whatsapp').publish(post(m), auth, ctx);
      expect(r.status, m).toBe('processing');
      if (r.status === 'processing') expect(r.pending.ref).toBe('0');
    }
  });
  it('after a dropped connection skips that recipient (never sends twice) and reports it unconfirmed', async () => {
    const auth = await connect('whatsapp');
    const r = await connector('whatsapp').publish(post('[fail:network]'), auth, ctx);
    expect(r.status).toBe('processing');
    if (r.status !== 'processing') return;
    expect(r.pending.ref).toBe('1');
    expect(r.pending.data?.unconfirmed).toBe('1');
    // every recipient dropped: the whole post is unconfirmed (ambiguous), so the executor holds it for a person
    await expect(
      connector('whatsapp').resume!(r.pending, auth, ctx, post('[fail:network]')),
    ).resolves.toMatchObject({ status: 'processing' });
    const last = { ...r.pending, ref: '2', data: { ...r.pending.data, unconfirmed: '2' } };
    await expect(connector('whatsapp').resume!(last, auth, ctx, post(''))).rejects.toMatchObject({
      kind: 'network',
      ambiguous: true,
    });
  });
  it('an expired token stops the broadcast; a rejected recipient is counted and skipped', async () => {
    const auth = await connect('whatsapp');
    await expect(connector('whatsapp').publish(post('[fail:auth]'), auth, ctx)).rejects.toMatchObject({
      kind: 'auth',
    });
    await expect(connector('whatsapp').publish(post('[fail:validation]'), auth, ctx)).rejects.toMatchObject({
      kind: 'validation',
    });
  });
});
