import { describe, expect, it, vi } from 'vitest';
import { backoffMs, canRetry, MAX_ATTEMPTS, xCostUsd } from './policy.js';
import { rollup, summary } from './rollup.js';
import { pickMedia, postToOptions, readOptions, versionToPost } from './post.js';
import { platformApps } from './apps.js';
import { MemoryMailer, QueueMailer, sendInBackground } from './mail.js';
import { emit, eventsChannel } from './events.js';
import { resolveMediaItem, toMediaItem } from './media.js';
import { triggerPublish, type Queues } from './queues.js';

describe('retry policy', () => {
  it('grows exponentially with full jitter, a 5 s floor and a 6 h cap', () => {
    expect(backoffMs(1, undefined, () => 0)).toBe(5_000);
    expect(backoffMs(1, undefined, () => 0.999)).toBe(29_970);
    expect(backoffMs(3, undefined, () => 0.5)).toBe(60_000);
    expect(backoffMs(30, undefined, () => 1)).toBe(6 * 3_600_000);
  });
  it('honours a longer Retry-After from the platform', () => {
    expect(backoffMs(1, 120_000, () => 0.1)).toBe(120_000);
  });
  it('stops after 8 attempts or 24 hours', () => {
    const t0 = new Date('2026-12-09T00:00:00Z');
    expect(canRetry(MAX_ATTEMPTS - 1, t0, new Date(t0.getTime() + 3_600_000))).toBe(true);
    expect(canRetry(MAX_ATTEMPTS, t0, t0)).toBe(false);
    expect(canRetry(1, t0, new Date(t0.getTime() + 25 * 3_600_000))).toBe(false);
  });
  it('prices X posts with and without a link', () => {
    expect(xCostUsd('hello')).toBe(0.015);
    expect(xCostUsd('see https://digisol.example')).toBe(0.2);
  });
});

describe('status roll-up', () => {
  it.each([
    [['published', 'published'], 'published'],
    [['published', 'failed'], 'partially_published'],
    [['handoff_pending', 'published'], 'published'],
    [['failed', 'failed'], 'failed'],
    [['queued', 'queued'], 'queued'],
    [['queued', 'publishing'], 'publishing'],
    [['published', 'queued'], 'publishing'],
  ] as const)('%j → %s', (v, out) => {
    expect(rollup([...v])).toBe(out);
  });
  it('shows scheduled while every version waits for a future time', () => {
    expect(rollup(['queued', 'queued'], true)).toBe('scheduled');
  });
  it('summarises counts', () => {
    expect(summary(['published', 'failed', 'handoff_pending', 'queued'])).toEqual({
      total: 4,
      published: 1,
      handoff: 1,
      failed: 1,
      pending: 1,
    });
  });
});

describe('version mapping', () => {
  it('round-trips options and builds the connector post', () => {
    const o = readOptions({
      format: 'link',
      link: 'https://x.example',
      title: 'T',
      settings: { a: 1 },
      alt: { m: 'alt' },
    });
    expect(o).toEqual({
      format: 'link',
      link: 'https://x.example',
      title: 'T',
      settings: { a: 1 },
      alt: { m: 'alt' },
    });
    const post = versionToPost({ platform: 'facebook', body: 'b', options: o }, []);
    expect(post).toMatchObject({
      platform: 'facebook',
      format: 'link',
      link: 'https://x.example',
      title: 'T',
      options: { a: 1 },
    });
    expect(postToOptions(post, o.alt)).toEqual(o);
    expect(readOptions(null)).toEqual({ format: 'text', settings: {} });
  });
  it('uses version media when present, else the master media in order', () => {
    const rows = [
      { postVersionId: null, position: 1, id: 'b' },
      { postVersionId: null, position: 0, id: 'a' },
      { postVersionId: 'v2', position: 0, id: 'c' },
    ];
    expect(pickMedia(rows, 'v1').map((r) => r.id)).toEqual(['a', 'b']);
    expect(pickMedia(rows, 'v2').map((r) => r.id)).toEqual(['c']);
  });
  it('signs Media Library uploads and keeps demo media on the public base URL', async () => {
    const row = {
      id: 'm2',
      kind: 'video',
      mime: 'video/mp4',
      bytes: 10n,
      storageKey: 'media/t/w/m2.mp4',
      width: null,
      height: null,
      durationMs: 1000,
      altText: null,
      isPlaceholder: false,
    };
    const presign = async (key: string, s: number) => `https://r2.example/${key}?exp=${s}`;
    expect((await resolveMediaItem(row as never, 'https://m.example/', presign)).url).toBe(
      'https://r2.example/media/t/w/m2.mp4?exp=21600',
    );
    expect(
      (await resolveMediaItem({ ...row, storageKey: 'demo/x/a.mp4' } as never, 'https://m.example/', presign))
        .url,
    ).toBe('https://m.example/a.mp4');
    expect((await resolveMediaItem(row as never, 'https://m.example/', undefined)).url).toContain(
      'm.example',
    );
  });
  it('maps a stored asset to a public media item', () => {
    const it = toMediaItem(
      {
        id: 'm1',
        kind: 'image',
        mime: 'image/jpeg',
        bytes: 10n,
        storageKey: 'demo/technology/a.jpg',
        width: 10,
        height: 5,
        durationMs: null,
        altText: 'alt',
        isPlaceholder: false,
      } as never,
      'https://media.example/demo-media',
    );
    expect(it).toEqual({
      id: 'm1',
      kind: 'image',
      mime: 'image/jpeg',
      bytes: 10,
      url: 'https://media.example/demo-media/a.jpg',
      width: 10,
      height: 5,
      altText: 'alt',
      isPlaceholder: false,
    });
  });
});

describe('platform apps', () => {
  it('refuses sandbox mode in production', () => {
    expect(() => platformApps({ NODE_ENV: 'production' }, 'sandbox', 'https://api.example')).toThrow(
      /not allowed/,
    );
  });
  it('lists only platforms with credentials in live mode', () => {
    const a = platformApps({ META_APP_ID: 'id', META_APP_SECRET: 's' }, 'live', 'https://api.example');
    expect(a.available()).toEqual(['facebook', 'instagram', 'whatsapp']);
    expect(a.app('facebook')?.redirectUri).toBe('https://api.example/api/channels/callback');
    expect(() => a.context('x', { async *chunks() {} })).toThrow(/X_CLIENT_ID/);
  });
  it('configures every platform in sandbox mode', () => {
    expect(platformApps({}, 'sandbox', 'http://localhost:4000').available()).toHaveLength(11);
  });
});

describe('mail and events', () => {
  const log = { info: vi.fn(), error: vi.fn() };
  it('queues mail and falls back to direct sending when the queue is down', async () => {
    const direct = new MemoryMailer();
    const add = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('redis down'));
    const m = new QueueMailer({ mail: { add } } as unknown as Pick<Queues, 'mail'>, direct, log);
    await m.send({ to: 'a@demo.example.com', subject: 's', text: 't', template: 'x' });
    expect(direct.outbox).toHaveLength(0);
    await m.send({ to: 'b@demo.example.com', subject: 's', text: 't', template: 'x' });
    expect(direct.last()?.to).toBe('b@demo.example.com');
  });
  it('never lets a background mail failure escape', async () => {
    const err = vi.fn();
    sendInBackground(
      { send: () => Promise.reject(new Error('smtp')) },
      { to: 'a', subject: 's', text: 't', template: 'x' },
      { error: err },
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(err).toHaveBeenCalled();
  });
  it('publishes live notices per tenant and ignores Redis errors', async () => {
    const publish = vi.fn().mockResolvedValue(1);
    await emit({ publish } as never, 't1', { type: 'post.updated', workspaceId: 'w', id: 'p' });
    expect(publish).toHaveBeenCalledWith(
      eventsChannel('t1'),
      JSON.stringify({ type: 'post.updated', workspaceId: 'w', id: 'p' }),
    );
    await expect(
      emit({ publish: vi.fn().mockRejectedValue(new Error('x')) } as never, 't1', {
        type: 'post.updated',
        workspaceId: 'w',
        id: 'p',
      }),
    ).resolves.toBeUndefined();
    await expect(
      emit(undefined, 't1', { type: 'post.updated', workspaceId: 'w', id: 'p' }),
    ).resolves.toBeUndefined();
  });
  it('derives the trigger id from job and time, with the right delay', async () => {
    const add = vi.fn();
    const now = new Date('2026-12-09T10:00:00Z');
    await triggerPublish(
      { publish: { add } } as unknown as Queues,
      { tenantId: 't', publishJobId: 'j' },
      new Date(now.getTime() + 60_000),
      now,
    );
    expect(add).toHaveBeenCalledWith(
      'publish',
      { tenantId: 't', publishJobId: 'j' },
      { jobId: `j-${now.getTime() + 60_000}`, delay: 60_000 },
    );
  });
});

describe('media reader and SMTP', () => {
  it('re-chunks a streamed download to the size the platform wants', async () => {
    const { HttpMediaReader } = await import('./media.js');
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(7).fill(1));
        c.enqueue(new Uint8Array(6).fill(2));
        c.close();
      },
    });
    const r = new HttpMediaReader((async () => new Response(body)) as typeof fetch);
    const sizes: number[] = [];
    for await (const ch of r.chunks(
      { id: 'm', kind: 'image', mime: 'image/jpeg', bytes: 13, url: 'https://m.example/a' },
      5,
    ))
      sizes.push(ch.length);
    expect(sizes).toEqual([5, 5, 3]);
    const bad = new HttpMediaReader((async () => new Response(null, { status: 404 })) as typeof fetch);
    await expect(async () => {
      for await (const _ of bad.chunks(
        { id: 'm', kind: 'image', mime: 'image/jpeg', bytes: 1, url: 'https://m.example/a' },
        5,
      ))
        void _;
    }).rejects.toThrow(/HTTP 404/);
  });
  it('logs and rethrows an SMTP failure so the mail queue retries', async () => {
    const { SmtpMailer } = await import('./mail.js');
    const log = { info: vi.fn(), error: vi.fn() };
    const m = new SmtpMailer('smtp://127.0.0.1:1', 'MediaDispatch <no-reply@demo.example.com>', log);
    await expect(
      m.send({ to: 'a@demo.example.com', subject: 's', text: 't', template: 'x' }),
    ).rejects.toThrow();
    expect(log.error).toHaveBeenCalled();
  });
  it('creates the nine queues with the right defaults', async () => {
    const { createQueues, QUEUE } = await import('./queues.js');
    const q = createQueues(
      { host: '127.0.0.1', port: 6379, lazyConnect: true, maxRetriesPerRequest: null },
      'mdunit',
    );
    expect([
      q.publish.name,
      q.mail.name,
      q.maintenance.name,
      q.webhooks.name,
      q.media.name,
      q.render.name,
      q.engage.name,
      q.growth.name,
      q.admin.name,
    ]).toEqual(Object.values(QUEUE));
    // a reply is sent once: a person decides whether to retry
    expect(q.engage.defaultJobOptions.attempts).toBe(1);
    // payments, SMS and AI work is never repeated on its own either
    expect(q.growth.defaultJobOptions.attempts).toBe(1);
    // webhook retries and data requests keep their own schedule in Postgres
    expect(q.admin.defaultJobOptions.attempts).toBe(1);
    expect(q.publish.defaultJobOptions.attempts).toBe(1);
    expect(q.mail.defaultJobOptions.attempts).toBe(5);
    expect(q.media.defaultJobOptions.attempts).toBe(4);
    expect(q.render.defaultJobOptions.attempts).toBe(2);
    await q.close();
  });
});
