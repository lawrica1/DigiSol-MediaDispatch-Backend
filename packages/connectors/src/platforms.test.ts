/**
 * Platform-specific behaviour against documented fixtures: error mapping, platform rules, idempotency lookups,
 * processing states. Response shapes follow the doc pages listed in docs/research/PHASE-3.2-RESEARCH.md.
 */
import { describe, expect, it } from 'vitest';
import { classifyMeta } from './platforms/meta.js';
import { littleText } from './platforms/linkedin.js';
import { classifyGoogle } from './platforms/google.js';
import { connector } from './registry.js';
import { FixtureFetch, MemoryMedia, TEST_APP, type FixtureRoute } from './testing/fixture-fetch.js';
import type { AdaptedPost, ChannelAuth, MediaItem, PlatformId } from './types.js';

const img: MediaItem = {
  id: 'i1',
  kind: 'image',
  mime: 'image/jpeg',
  bytes: 300_000,
  width: 1080,
  height: 1080,
  url: 'https://media.example.test/i1.jpg',
  altText: 'alt',
};
const mp4: MediaItem = {
  id: 'v1',
  kind: 'video',
  mime: 'video/mp4',
  bytes: 2_000_000,
  width: 1080,
  height: 1920,
  durationMs: 30_000,
  fps: 30,
  url: 'https://media.example.test/v1.mp4',
};
const auth: ChannelAuth = { accessToken: 'tok', refreshToken: 'ref', externalAccountId: 'acct-1' };

function setup(routes: FixtureRoute[]) {
  const f = new FixtureFetch(routes);
  return {
    f,
    ctx: {
      fetch: f.fetch,
      app: TEST_APP,
      media: new MemoryMedia(),
      now: () => new Date('2026-12-09T10:00:00Z'),
    },
  };
}
const post = (platform: PlatformId, o: Partial<AdaptedPost> = {}): AdaptedPost => ({
  platform,
  format: 'text',
  body: 'Hello Buea',
  media: [],
  options: {},
  ...o,
});
const blockers = (p: AdaptedPost) =>
  connector(p.platform)
    .validate(p)
    .filter((i) => i.severity === 'blocker')
    .map((i) => i.code);

describe('Meta error mapping', () => {
  it.each([
    [190, 'auth'],
    [10, 'permission'],
    [200, 'permission'],
    [4, 'rate_limit'],
    [80001, 'rate_limit'],
    [368, 'policy'],
    [2, 'platform'],
    [100, 'validation'],
  ])('code %i → %s', (code, kind) => {
    expect(classifyMeta(400, { error: { code } })?.kind).toBe(kind);
  });
  it('ignores bodies without a code and honours is_transient', () => {
    expect(classifyMeta(400, {})).toBeUndefined();
    expect(classifyMeta(400, { error: { code: 999, is_transient: true } })?.kind).toBe('platform');
  });
});

describe('Facebook', () => {
  it('posts a link and turns an expired token into reconnect_needed', async () => {
    const { f, ctx } = setup([
      { method: 'POST', url: '/acct-1/feed', json: { id: 'acct-1_9' }, times: 1 },
      {
        url: '/acct-1?fields',
        status: 400,
        json: { error: { code: 190, message: 'Error validating access token' } },
      },
    ]);
    const r = await connector('facebook').publish(
      post('facebook', { format: 'link', link: 'https://m.example' }),
      auth,
      ctx,
    );
    expect(r).toEqual({
      status: 'published',
      externalId: 'acct-1_9',
      url: 'https://www.facebook.com/acct-1_9',
    });
    expect(f.calls[0]!.body).toEqual({ message: 'Hello Buea', link: 'https://m.example' });
    expect(f.calls[0]!.headers.authorization).toBe('Bearer tok');
    expect(await connector('facebook').health(auth, ctx)).toMatchObject({ health: 'reconnect_needed' });
  });
  it('waits for video processing and reports processing errors', async () => {
    const { ctx } = setup([
      { url: 'fields=status', json: { status: { video_status: 'processing' } }, times: 1 },
      {
        url: 'fields=status',
        json: { status: { video_status: 'error', processing_phase: { error: { message: 'bad codec' } } } },
      },
    ]);
    const p = post('facebook', { format: 'video', media: [mp4] });
    expect(await connector('facebook').resume!({ step: 'video', ref: 'v9' }, auth, ctx, p)).toMatchObject({
      status: 'processing',
    });
    await expect(connector('facebook').resume!({ step: 'video', ref: 'v9' }, auth, ctx, p)).rejects.toThrow(
      'bad codec',
    );
  });
  it('finds a post made by an earlier attempt', async () => {
    const { f, ctx } = setup([
      {
        url: '/published_posts',
        json: { data: [{ id: 'acct-1_5', message: 'Hello  Buea', created_time: '2026-12-09T10:00:00Z' }] },
      },
    ]);
    expect(
      await connector('facebook').findExisting!(
        post('facebook'),
        auth,
        new Date('2026-12-09T09:59:00Z'),
        ctx,
      ),
    ).toEqual({ externalId: 'acct-1_5', url: 'https://www.facebook.com/acct-1_5' });
    expect(f.calls[0]!.url).toContain('since=1796810340');
  });
  it('rejects reels without one video and mixed video posts', () => {
    expect(blockers(post('facebook', { format: 'reel', media: [img] }))).toContain('reel_needs_one_video');
    expect(blockers(post('facebook', { format: 'carousel', media: [img, mp4] }))).toContain(
      'fb_video_single',
    );
  });
  it('refuses to publish what Preflight blocks', async () => {
    const { ctx } = setup([]);
    await expect(
      connector('facebook').publish(post('facebook', { body: 'x'.repeat(70_000) }), auth, ctx),
    ).rejects.toMatchObject({ kind: 'validation' });
  });
});

describe('Instagram', () => {
  it('stops at the publishing budget as a quota error', async () => {
    const { ctx } = setup([{ url: 'content_publishing_limit', json: { data: [{ quota_usage: 50 }] } }]);
    await expect(
      connector('instagram').publish(post('instagram', { format: 'image', media: [img] }), auth, ctx),
    ).rejects.toMatchObject({ kind: 'quota', retryable: true });
  });
  it('follows container states', async () => {
    const p = post('instagram', { format: 'reel', media: [mp4] });
    const pend = { step: 'container', ref: 'c1' };
    const states = async (code: string) => {
      const { ctx } = setup([{ url: 'fields=status_code', json: { status_code: code, status: 'x' } }]);
      return connector('instagram').resume!(pend, auth, ctx, p);
    };
    expect(await states('IN_PROGRESS')).toMatchObject({ status: 'processing' });
    await expect(states('ERROR')).rejects.toMatchObject({ kind: 'validation' });
    await expect(states('PUBLISHED')).rejects.toMatchObject({ ambiguous: true });
  });
  it('requires 2+ carousel items and one video per reel', () => {
    expect(blockers(post('instagram', { format: 'carousel', media: [img] }))).toContain('carousel_min');
    expect(blockers(post('instagram', { format: 'reel', media: [img] }))).toContain('reel_needs_one_video');
  });
  it('matches an existing post by caption and time', async () => {
    const { ctx } = setup([
      {
        url: '/media?fields',
        json: {
          data: [
            { id: 'old', caption: 'Hello Buea', timestamp: '2026-12-01T00:00:00Z' },
            {
              id: 'm7',
              caption: 'Hello Buea',
              timestamp: '2026-12-09T10:00:00Z',
              permalink: 'https://instagram.com/p/7',
            },
          ],
        },
      },
    ]);
    expect(
      await connector('instagram').findExisting!(
        post('instagram'),
        auth,
        new Date('2026-12-09T09:59:30Z'),
        ctx,
      ),
    ).toEqual({ externalId: 'm7', url: 'https://instagram.com/p/7' });
  });
});

describe('Threads', () => {
  it('reports container errors and keeps waiting while in progress', async () => {
    const p = post('threads', { format: 'video', media: [mp4] });
    const { ctx } = setup([
      { url: 'fields=status', json: { status: 'IN_PROGRESS' }, times: 1 },
      { url: 'fields=status', json: { status: 'ERROR', error_message: 'FAILED_DOWNLOADING_VIDEO' } },
    ]);
    expect(await connector('threads').resume!({ step: 'container', ref: 'c' }, auth, ctx, p)).toMatchObject({
      status: 'processing',
    });
    await expect(connector('threads').resume!({ step: 'container', ref: 'c' }, auth, ctx, p)).rejects.toThrow(
      'FAILED_DOWNLOADING_VIDEO',
    );
    expect(blockers(post('threads', { format: 'carousel', media: [img] }))).toContain('carousel_min');
  });
});

describe('WhatsApp', () => {
  const opts = { templateName: 'menu', recipients: ['237600000001', '237600000002', '237600000003'] };
  it('validates template, consented recipients and number format', () => {
    expect(blockers(post('whatsapp', { format: 'template' }))).toEqual(
      expect.arrayContaining(['wa_template_required', 'wa_no_recipients']),
    );
    expect(
      blockers(
        post('whatsapp', { format: 'template', options: { templateName: 't', recipients: ['+237 6'] } }),
      ),
    ).toContain('wa_bad_numbers');
  });
  it('skips bad recipients, pauses on rate limits and resumes without resending', async () => {
    const { f, ctx } = setup([
      { url: '/messages', json: { messages: [{ id: 'wamid.1' }] }, times: 1 },
      {
        url: '/messages',
        status: 400,
        json: { error: { code: 131026, message: 'not on WhatsApp' } },
        times: 1,
      },
      {
        url: '/messages',
        status: 429,
        json: { error: { code: 80007, message: 'rate' } },
        headers: { 'retry-after': '5' },
        times: 1,
      },
      { url: '/messages', json: { messages: [{ id: 'wamid.3' }] } },
    ]);
    const p = post('whatsapp', {
      format: 'template',
      media: [img],
      options: { ...opts, recipients: [...opts.recipients, '237600000004'], bodyParams: ['Fri'] },
    });
    const r1 = await connector('whatsapp').publish(p, auth, ctx);
    expect(r1).toMatchObject({
      status: 'processing',
      pending: { step: 'broadcast', ref: '2' },
      retryInMs: 5000,
    });
    if (r1.status !== 'processing') throw new Error('expected processing');
    const r2 = await connector('whatsapp').resume!(r1.pending, auth, ctx, p);
    expect(r2).toMatchObject({ status: 'published', externalId: 'wamid.1', detail: { sent: 3, failed: 1 } });
    expect(f.find('/messages').map((c) => (c.body as { to: string }).to)).toEqual([
      '237600000001',
      '237600000002',
      '237600000003', // refused by the rate limit, so not delivered…
      '237600000003', // …and sent once on resume
      '237600000004',
    ]);
  });
  it('fails when nobody could be reached and stops on auth errors', async () => {
    const bad = setup([{ url: '/messages', status: 400, json: { error: { code: 131026 } } }]);
    await expect(
      connector('whatsapp').publish(post('whatsapp', { format: 'template', options: opts }), auth, bad.ctx),
    ).rejects.toThrow('no message accepted');
    const expired = setup([{ url: '/messages', status: 401, json: { error: { code: 190 } } }]);
    await expect(
      connector('whatsapp').publish(
        post('whatsapp', { format: 'template', options: opts }),
        auth,
        expired.ctx,
      ),
    ).rejects.toMatchObject({ kind: 'auth' });
  });
  it('prepares a hand-off for Channels', async () => {
    const { ctx } = setup([]);
    expect(
      await connector('whatsapp').publish(
        post('whatsapp', { format: 'handoff', options: { handoff: 'channel' } }),
        auth,
        ctx,
      ),
    ).toMatchObject({ status: 'handoff', instructions: 'whatsapp_channel' });
  });
});

describe('X', () => {
  it('flags link cost, media combos and GIF size', () => {
    const v = (p: AdaptedPost) => connector('x').validate(p);
    expect(v(post('x', { body: 'Menu https://m.example' })).find((i) => i.code === 'x_cost')).toMatchObject({
      severity: 'warning',
      fix: { id: 'remove_link' },
    });
    expect(v(post('x')).find((i) => i.code === 'x_cost')?.severity).toBe('tip');
    expect(
      blockers(post('x', { media: [{ ...img, mime: 'image/gif', bytes: 16 * 1024 * 1024 }, img] })),
    ).toEqual(expect.arrayContaining(['x_media_combo', 'x_gif_size']));
  });
  it('maps a spend cap to quota and duplicates to validation', async () => {
    const cap = setup([{ url: '/2/tweets', status: 402, json: { title: 'CreditsDepleted' } }]);
    await expect(connector('x').publish(post('x'), auth, cap.ctx)).rejects.toMatchObject({ kind: 'quota' });
    const dup = setup([
      {
        url: '/2/tweets',
        status: 403,
        json: { detail: 'You are not allowed to create a Tweet with duplicate content.' },
      },
    ]);
    await expect(connector('x').publish(post('x'), auth, dup.ctx)).rejects.toMatchObject({
      kind: 'validation',
      platformCode: 'duplicate',
    });
  });
  it('waits for video processing then posts', async () => {
    const { f, ctx } = setup([
      { url: '/media/upload/initialize', json: { data: { id: 'm1' } } },
      { url: '/append', status: 204 },
      {
        url: '/finalize',
        json: { data: { id: 'm1', processing_info: { state: 'pending', check_after_secs: 3 } } },
      },
      {
        url: 'command=STATUS',
        json: { data: { processing_info: { state: 'in_progress', check_after_secs: 4 } } },
        times: 1,
      },
      { url: 'command=STATUS', json: { data: { processing_info: { state: 'succeeded' } } } },
      { url: '/2/tweets', json: { data: { id: '99' } } },
    ]);
    const p = post('x', { format: 'video', media: [{ ...mp4, width: 720, height: 1280 }] });
    const r = await connector('x').publish(p, auth, ctx);
    if (r.status !== 'processing') throw new Error('expected processing');
    expect(await connector('x').resume!(r.pending, auth, ctx, p)).toMatchObject({
      status: 'processing',
      retryInMs: 4000,
    });
    expect(await connector('x').resume!(r.pending, auth, ctx, p)).toMatchObject({
      status: 'published',
      externalId: '99',
    });
    expect(f.find('/2/tweets')[0]!.body).toEqual({ text: 'Hello Buea', media: { media_ids: ['m1'] } });
  });
  it('fails on media processing failure and needs a refresh token', async () => {
    const { ctx } = setup([
      {
        url: 'command=STATUS',
        json: { data: { processing_info: { state: 'failed', error: { message: 'InvalidMedia' } } } },
      },
    ]);
    await expect(connector('x').resume!({ step: 'media', ref: 'm1' }, auth, ctx, post('x'))).rejects.toThrow(
      'InvalidMedia',
    );
    await expect(connector('x').refresh!({ ...auth, refreshToken: undefined }, ctx)).rejects.toMatchObject({
      kind: 'auth',
    });
  });
});

describe('LinkedIn', () => {
  it('escapes little text and turns hashtags into real hashtags', () => {
    expect(littleText('Hi (Buea) #Ndole @x_y [1]')).toBe(
      'Hi \\(Buea\\) {hashtag|\\#|Ndole} \\@x\\_y \\[1\\]',
    );
  });
  it('sends version headers and reads the post URN from the header', async () => {
    const { f, ctx } = setup([
      { url: '/rest/posts', status: 201, headers: { 'x-restli-id': 'urn:li:share:1' } },
    ]);
    const r = await connector('linkedin').publish(
      post('linkedin', { format: 'link', link: 'https://m.example', title: 'Menu' }),
      auth,
      ctx,
    );
    expect(r).toMatchObject({
      externalId: 'urn:li:share:1',
      url: 'https://www.linkedin.com/feed/update/urn:li:share:1',
    });
    expect(f.calls[0]!.headers['linkedin-version']).toBe('202605');
    expect(f.calls[0]!.headers['x-restli-protocol-version']).toBe('2.0.0');
    expect(f.calls[0]!.body).toMatchObject({
      content: { article: { source: 'https://m.example', title: 'Menu' } },
    });
  });
  it('treats a missing id header as ambiguous and follows video states', async () => {
    const a = setup([{ url: '/rest/posts', status: 201 }]);
    await expect(connector('linkedin').publish(post('linkedin'), auth, a.ctx)).rejects.toMatchObject({
      ambiguous: true,
    });
    const p = post('linkedin', { format: 'video', media: [mp4] });
    const b = setup([
      { url: '/rest/videos/', json: { status: 'PROCESSING' }, times: 1 },
      { url: '/rest/videos/', json: { status: 'PROCESSING_FAILED' } },
    ]);
    expect(
      await connector('linkedin').resume!({ step: 'video', ref: 'urn:li:video:1' }, auth, b.ctx, p),
    ).toMatchObject({ status: 'processing' });
    await expect(
      connector('linkedin').resume!({ step: 'video', ref: 'urn:li:video:1' }, auth, b.ctx, p),
    ).rejects.toMatchObject({ kind: 'validation' });
    expect(blockers(post('linkedin', { format: 'video', media: [mp4, mp4] }))).toContain('li_one_video');
  });
  it('maps 426 to a platform version problem and requires a refresh token', async () => {
    const { ctx } = setup([{ url: '/rest/posts', status: 426, json: { message: 'version' } }]);
    await expect(connector('linkedin').publish(post('linkedin'), auth, ctx)).rejects.toMatchObject({
      kind: 'platform',
    });
    await expect(
      connector('linkedin').refresh!({ ...auth, refreshToken: undefined }, ctx),
    ).rejects.toMatchObject({ kind: 'auth' });
  });
  it('finds an existing post by commentary', async () => {
    const { ctx } = setup([
      {
        url: '/rest/posts?q=author',
        json: {
          elements: [
            { id: 'urn:li:share:7', commentary: 'Hello Buea', createdAt: Date.parse('2026-12-09T10:00:00Z') },
          ],
        },
      },
    ]);
    expect(
      await connector('linkedin').findExisting!(
        post('linkedin'),
        auth,
        new Date('2026-12-09T09:59:00Z'),
        ctx,
      ),
    ).toMatchObject({ externalId: 'urn:li:share:7' });
  });
});

describe('TikTok', () => {
  const ok = {
    privacyLevel: 'SELF_ONLY',
    allowComment: false,
    allowDuet: false,
    allowStitch: false,
    consent: true,
  };
  it('requires the creator’s explicit choices', () => {
    const b = blockers(post('tiktok', { format: 'video', media: [mp4] }));
    expect(b).toEqual(
      expect.arrayContaining(['tiktok_privacy_required', 'tiktok_interaction_required', 'tiktok_consent']),
    );
    expect(
      blockers(post('tiktok', { format: 'video', media: [mp4], options: { ...ok, commercial: true } })),
    ).toContain('tiktok_commercial_type');
    expect(
      blockers(
        post('tiktok', {
          format: 'video',
          media: [mp4],
          options: { ...ok, commercial: true, brandedContent: true },
        }),
      ),
    ).toContain('tiktok_branded_private');
    expect(blockers(post('tiktok', { format: 'video', media: [mp4], options: ok }))).toEqual([]);
  });
  it('honours creator_info: offered privacy levels and max duration', async () => {
    const info = (o: object) => ({
      url: 'creator_info',
      json: {
        data: {
          privacy_level_options: ['PUBLIC_TO_EVERYONE'],
          max_video_post_duration_sec: 600,
          comment_disabled: true,
          duet_disabled: false,
          stitch_disabled: false,
          ...o,
        },
        error: { code: 'ok' },
      },
    });
    const a = setup([info({})]);
    await expect(
      connector('tiktok').publish(
        post('tiktok', { format: 'video', media: [mp4], options: ok }),
        auth,
        a.ctx,
      ),
    ).rejects.toMatchObject({ platformCode: 'privacy_level_option_mismatch' });
    const b = setup([info({ privacy_level_options: ['SELF_ONLY'], max_video_post_duration_sec: 10 })]);
    await expect(
      connector('tiktok').publish(
        post('tiktok', { format: 'video', media: [mp4], options: ok }),
        auth,
        b.ctx,
      ),
    ).rejects.toThrow("creator's limit");
    const c = setup([
      info({ privacy_level_options: ['SELF_ONLY'] }),
      { url: '/video/init/', json: { data: { publish_id: 'p1' }, error: { code: 'ok' } } },
    ]);
    await connector('tiktok').publish(
      post('tiktok', { format: 'video', media: [mp4], options: { ...ok, allowComment: true } }),
      auth,
      c.ctx,
    );
    expect(c.f.find('/video/init/')[0]!.body).toMatchObject({
      post_info: { privacy_level: 'SELF_ONLY', disable_comment: true },
      source_info: { source: 'PULL_FROM_URL' },
    });
  });
  it('maps TikTok error codes', async () => {
    const { ctx } = setup([
      {
        url: 'creator_info',
        status: 429,
        json: { error: { code: 'spam_risk_too_many_posts', message: 'too many' } },
      },
    ]);
    await expect(
      connector('tiktok').publish(
        post('tiktok', { format: 'video', media: [mp4], options: { ...ok } }),
        auth,
        ctx,
      ),
    ).rejects.toMatchObject({ kind: 'quota' });
    const b = setup([
      { url: '/user/info/', json: { error: { code: 'access_token_invalid', message: 'expired' } } },
    ]);
    expect(await connector('tiktok').health(auth, b.ctx)).toMatchObject({ health: 'reconnect_needed' });
  });
  it('reads publish status: inbox, private, failed, in progress', async () => {
    const st = async (data: object) => {
      const { ctx } = setup([{ url: 'status/fetch', json: { data, error: { code: 'ok' } } }]);
      return connector('tiktok').resume!({ step: 'publish', ref: 'p1' }, auth, ctx, post('tiktok'));
    };
    expect(await st({ status: 'SEND_TO_USER_INBOX' })).toMatchObject({
      status: 'published',
      detail: { inbox: true },
    });
    expect(await st({ status: 'PUBLISH_COMPLETE' })).toMatchObject({
      status: 'published',
      detail: { visibility: 'private' },
    });
    expect(await st({ status: 'PROCESSING_DOWNLOAD' })).toMatchObject({ status: 'processing' });
    await expect(st({ status: 'FAILED', fail_reason: 'frame_rate_check_failed' })).rejects.toMatchObject({
      platformCode: 'frame_rate_check_failed',
    });
  });
});

describe('YouTube', () => {
  const opts = { madeForKids: false, paidPlacement: false, privacy: 'private' };
  it('requires declarations, privacy, byte-limited description and no angle brackets', () => {
    const b = blockers(
      post('youtube', { format: 'video', media: [mp4], title: 'T <b>', body: 'é'.repeat(2600) }),
    );
    expect(b).toEqual(
      expect.arrayContaining([
        'yt_made_for_kids',
        'yt_paid_placement',
        'yt_privacy',
        'yt_description_bytes',
        'yt_angle_brackets',
      ]),
    );
  });
  it('uploads in resumable chunks and resumes after 308', async () => {
    const { f, ctx } = setup([
      {
        method: 'POST',
        url: 'uploadType=resumable',
        headers: { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=u1' },
      },
      { method: 'PUT', url: 'upload_id=u1', status: 308, times: 1 },
      { method: 'PUT', url: 'upload_id=u1', status: 201, json: { id: 'yt1' } },
    ]);
    const p = post('youtube', {
      format: 'video',
      title: 'Ndolé',
      media: [{ ...mp4, bytes: 9 * 1024 * 1024 }],
      options: opts,
    });
    expect(await connector('youtube').publish(p, auth, ctx)).toEqual({
      status: 'published',
      externalId: 'yt1',
      url: 'https://youtu.be/yt1',
    });
    const puts = f.calls.filter((c) => c.method === 'PUT');
    expect(puts[0]!.headers['content-range']).toBe(`bytes 0-${8 * 1024 * 1024 - 1}/${9 * 1024 * 1024}`);
    expect(f.calls[0]!.body).toMatchObject({
      status: { selfDeclaredMadeForKids: false, privacyStatus: 'private' },
      paidProductPlacementDetails: { hasPaidProductPlacement: false },
    });
  });
  it('maps quota errors and missing session URLs', async () => {
    expect(classifyGoogle(403, { error: { errors: [{ reason: 'quotaExceeded' }] } })?.kind).toBe('quota');
    expect(classifyGoogle(403, { error: { status: 'PERMISSION_DENIED' } })?.kind).toBe('permission');
    expect(classifyGoogle(400, {})).toBeUndefined();
    const p = post('youtube', { format: 'video', title: 'T', media: [mp4], options: opts });
    const a = setup([
      {
        url: 'uploadType=resumable',
        status: 403,
        json: { error: { errors: [{ reason: 'uploadLimitExceeded' }] } },
      },
    ]);
    await expect(connector('youtube').publish(p, auth, a.ctx)).rejects.toMatchObject({ kind: 'quota' });
    const b = setup([{ url: 'uploadType=resumable', json: {} }]);
    await expect(connector('youtube').publish(p, auth, b.ctx)).rejects.toMatchObject({ kind: 'platform' });
    const c = setup([
      {
        method: 'POST',
        url: 'uploadType=resumable',
        headers: { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=u2' },
      },
      { method: 'PUT', url: 'upload_id=u2', status: 503, text: 'busy' },
    ]);
    await expect(connector('youtube').publish(p, auth, c.ctx)).rejects.toMatchObject({
      kind: 'platform',
      httpStatus: 503,
    });
    const d = setup([
      {
        method: 'POST',
        url: 'uploadType=resumable',
        headers: { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=u3' },
      },
      { method: 'PUT', url: 'upload_id=u3', networkError: 'reset' },
    ]);
    await expect(connector('youtube').publish(p, auth, d.ctx)).rejects.toMatchObject({
      kind: 'network',
      ambiguous: true,
    });
  });
  it('finds an upload by title through the uploads playlist', async () => {
    const { ctx } = setup([
      {
        url: 'part=contentDetails',
        json: { items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU1' } } }] },
      },
      {
        url: '/playlistItems',
        json: {
          items: [
            {
              snippet: {
                title: 'Ndolé',
                publishedAt: '2026-12-09T10:00:00Z',
                resourceId: { videoId: 'yt9' },
              },
            },
          ],
        },
      },
    ]);
    expect(
      await connector('youtube').findExisting!(
        post('youtube', { title: 'Ndolé' }),
        auth,
        new Date('2026-12-09T09:59:00Z'),
        ctx,
      ),
    ).toEqual({ externalId: 'yt9', url: 'https://youtu.be/yt9' });
    const none = setup([{ url: 'part=contentDetails', json: { items: [] } }]);
    expect(await connector('youtube').findExisting!(post('youtube'), auth, new Date(), none.ctx)).toBeNull();
  });
  it('turns invalid_grant into reconnect', async () => {
    const { ctx } = setup([
      { url: 'oauth2.googleapis.com/token', status: 400, json: { error: 'invalid_grant' } },
    ]);
    await expect(connector('youtube').refresh!(auth, ctx)).rejects.toMatchObject({ kind: 'auth' });
    await expect(
      connector('youtube').refresh!({ ...auth, refreshToken: undefined }, ctx),
    ).rejects.toMatchObject({ kind: 'auth' });
  });
});

describe('Pinterest', () => {
  it('requires a board and handles failed video processing', async () => {
    expect(blockers(post('pinterest', { format: 'pin', media: [img] }))).toContain(
      'pinterest_board_required',
    );
    const p = post('pinterest', { format: 'pin', media: [mp4], options: { boardId: 'b' } });
    const { ctx } = setup([
      { url: '/v5/media/', json: { status: 'registered' }, times: 1 },
      { url: '/v5/media/', json: { status: 'failed' } },
    ]);
    expect(await connector('pinterest').resume!({ step: 'media', ref: 'pm' }, auth, ctx, p)).toMatchObject({
      status: 'processing',
    });
    await expect(
      connector('pinterest').resume!({ step: 'media', ref: 'pm' }, auth, ctx, p),
    ).rejects.toMatchObject({ kind: 'validation' });
    await expect(
      connector('pinterest').refresh!({ ...auth, refreshToken: undefined }, ctx),
    ).rejects.toMatchObject({ kind: 'auth' });
  });
});

describe('Telegram', () => {
  it('uploads large media by multipart and never leaks the bot token', async () => {
    const { f, ctx } = setup([
      { url: '/sendPhoto', json: { ok: true, result: { message_id: 5, chat: { id: -100 } } } },
    ]);
    const big = { ...img, bytes: 8 * 1024 * 1024 };
    const r = await connector('telegram').publish(
      post('telegram', { format: 'image', media: [big] }),
      { ...auth, externalAccountId: '-100', extra: { username: 'mboa' } },
      ctx,
    );
    expect(r).toEqual({ status: 'published', externalId: '-100:5', url: 'https://t.me/mboa/5' });
    expect(f.calls[0]!.body).toMatchObject({ chat_id: '-100', photo: '<blob 8388608>' });
    const bad = setup([
      {
        url: '/sendMessage',
        status: 403,
        json: {
          ok: false,
          error_code: 403,
          description: 'Forbidden: bot is not a member of the channel chat',
        },
      },
    ]);
    const err = await connector('telegram')
      .publish(post('telegram'), auth, bad.ctx)
      .catch((e: Error) => e);
    expect(err).toMatchObject({ kind: 'permission' });
    expect((err as Error).message).not.toContain(TEST_APP.clientSecret);
  });
  it('honours retry_after on 429 and checks admin rights', async () => {
    const { ctx } = setup([
      {
        url: '/sendMessage',
        status: 429,
        json: {
          ok: false,
          error_code: 429,
          description: 'Too Many Requests: retry after 7',
          parameters: { retry_after: 7 },
        },
      },
    ]);
    await expect(connector('telegram').publish(post('telegram'), auth, ctx)).rejects.toMatchObject({
      kind: 'rate_limit',
      retryAfterMs: 7000,
    });
    const member = setup([
      { url: '/getMe', json: { ok: true, result: { id: 1 } } },
      { url: '/getChatMember', json: { ok: true, result: { status: 'member' } } },
    ]);
    expect(await connector('telegram').health(auth, member.ctx)).toMatchObject({
      health: 'permission_missing',
    });
    await expect(
      connector('telegram').connectManual!({ chat: 'not a chat' }, member.ctx),
    ).rejects.toMatchObject({ kind: 'validation' });
    const noAdmin = setup([
      { url: '/getChat', json: { ok: true, result: { id: -100, type: 'channel' } } },
      { url: '/getMe', json: { ok: true, result: { id: 1 } } },
      { url: '/getChatMember', json: { ok: true, result: { status: 'left' } } },
    ]);
    await expect(
      connector('telegram').connectManual!({ chat: '@mboafoods' }, noAdmin.ctx),
    ).rejects.toMatchObject({ kind: 'permission' });
    await expect(connector('telegram').exchangeCode('c', 'v', noAdmin.ctx)).rejects.toMatchObject({
      kind: 'validation',
    });
  });
});

describe('Google Business Profile', () => {
  it('validates CTA, link and event dates', () => {
    expect(blockers(post('google_business', { format: 'update', options: { cta: 'BUY_NOW' } }))).toContain(
      'gbp_cta',
    );
    expect(blockers(post('google_business', { format: 'update', options: { cta: 'ORDER' } }))).toContain(
      'gbp_cta_link',
    );
    expect(
      blockers(
        post('google_business', {
          format: 'event',
          options: { startDate: '2026-12-10', endDate: '2026-12-01' },
        }),
      ),
    ).toEqual(expect.arrayContaining(['gbp_title', 'gbp_dates']));
  });
  it('maps rejected posts to policy errors and matches existing posts', async () => {
    const { ctx } = setup([{ url: '/localPosts', json: { name: 'p', state: 'REJECTED' } }]);
    await expect(
      connector('google_business').publish(post('google_business', { format: 'update' }), auth, ctx),
    ).rejects.toMatchObject({ kind: 'policy' });
    const b = setup([
      {
        url: '/localPosts?pageSize',
        json: { localPosts: [{ name: 'lp1', summary: 'Hello Buea', createTime: '2026-12-09T10:00:00Z' }] },
      },
    ]);
    expect(
      await connector('google_business').findExisting!(
        post('google_business'),
        auth,
        new Date('2026-12-09T09:59:00Z'),
        b.ctx,
      ),
    ).toEqual({ externalId: 'lp1' });
  });
});
