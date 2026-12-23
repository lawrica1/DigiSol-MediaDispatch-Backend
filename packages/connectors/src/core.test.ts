import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConnectorError, kindFromStatus, retryAfterFrom } from './errors.js';
import { call, expiresAt, redactUrl } from './http.js';
import { LIMITS, limitRows, limitsFor } from './limits.js';
import { checkLimits } from './rules.js';
import {
  codePoints,
  firstLine,
  hashtags,
  keepHashtags,
  keepMentions,
  mentions,
  truncate,
  urls,
  xWeightedLength,
} from './text.js';
import { FixtureFetch, MemoryMedia, TEST_APP } from './testing/fixture-fetch.js';
import {
  metaEvents,
  metaHandshake,
  verifyMetaSignature,
  verifyTelegramSecret,
  verifyTikTokSignature,
} from './webhooks.js';
import { CONNECTORS, connector, isPlatform } from './registry.js';
import { PLATFORMS, type AdaptedPost, type MediaItem } from './types.js';
import { defaultAdapt, sameText } from './base.js';

const img = (o: Partial<MediaItem> = {}): MediaItem => ({
  id: 'm1',
  kind: 'image',
  mime: 'image/jpeg',
  bytes: 200_000,
  width: 1080,
  height: 1080,
  url: 'https://media.example.test/m1.jpg',
  altText: 'Plate of ndolé',
  ...o,
});
const vid = (o: Partial<MediaItem> = {}): MediaItem => ({
  id: 'v1',
  kind: 'video',
  mime: 'video/mp4',
  bytes: 8_000_000,
  width: 1080,
  height: 1920,
  durationMs: 30_000,
  fps: 30,
  url: 'https://media.example.test/v1.mp4',
  ...o,
});
const post = (o: Partial<AdaptedPost>): AdaptedPost => ({
  platform: 'instagram',
  format: 'image',
  body: 'Hello',
  media: [img()],
  options: {},
  ...o,
});
const codes = (p: AdaptedPost) => checkLimits(p).map((i) => i.code);

describe('text measuring', () => {
  it('counts X weighted characters with URLs as 23 and wide characters as 2', () => {
    expect(xWeightedLength('hello')).toBe(5);
    expect(xWeightedLength('see https://digisol.example/a/very/long/path/indeed')).toBe(4 + 23);
    expect(xWeightedLength('漢字')).toBe(4);
    expect(xWeightedLength('é')).toBe(1);
  });
  it('finds hashtags, mentions and urls', () => {
    const s = 'Taste #Ndolé at @mboa.foods and #Buea2026 https://x.test/a mail a@b.c';
    expect(hashtags(s)).toEqual(['Ndolé', 'Buea2026']);
    expect(mentions(s)).toEqual(['mboa.foods']);
    expect(urls(s)).toEqual(['https://x.test/a']);
    expect(codePoints('🙂a')).toBe(2);
  });
  it('truncates on a word boundary with an ellipsis', () => {
    const t = truncate('one two three four five six seven', 20);
    expect(codePoints(t)).toBeLessThanOrEqual(20);
    expect(t.endsWith('…')).toBe(true);
    expect(truncate('short', 20)).toBe('short');
    expect(xWeightedLength(truncate('a '.repeat(200), 280, xWeightedLength))).toBeLessThanOrEqual(280);
  });
  it('keeps the first N hashtags and mentions', () => {
    expect(keepHashtags('a #one #two #three b', 2)).toBe('a #one #two b');
    expect(keepMentions('hi @a @b @c', 1)).toBe('hi @a b c');
    expect(firstLine('\n  Title line \nrest')).toBe('Title line');
  });
});

describe('platform limits', () => {
  it('has rules, sources and a check date for all 11 platforms', () => {
    expect(Object.keys(LIMITS).sort()).toEqual([...PLATFORMS].sort());
    for (const l of Object.values(LIMITS)) {
      expect(l.sources.length).toBeGreaterThan(0);
      for (const s of l.sources) expect(s).toMatch(/^https:\/\//);
      expect(l.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    expect(limitRows()).toHaveLength(11);
    expect(limitsFor('x').text.measure).toBe('x');
  });
});

describe('generic rules', () => {
  it('passes a valid Instagram image', () => {
    expect(checkLimits(post({})).filter((i) => i.severity === 'blocker')).toEqual([]);
  });
  it('blocks long text, too many hashtags and mentions with auto-fixes', () => {
    const body = 'x'.repeat(2201);
    const issues = checkLimits(post({ body }));
    expect(issues.find((i) => i.code === 'body_too_long')?.fix?.id).toBe('truncate_body');
    const tags = Array.from({ length: 31 }, (_, i) => `#t${i}`).join(' ');
    expect(codes(post({ body: tags }))).toContain('too_many_hashtags');
    const ments = Array.from({ length: 21 }, (_, i) => `@u${i}`).join(' ');
    expect(codes(post({ body: ments }))).toContain('too_many_mentions');
  });
  it('uses the caption limit when Telegram has media and the text limit otherwise', () => {
    const body = 'y'.repeat(2000);
    expect(codes(post({ platform: 'telegram', format: 'image', body }))).toContain('body_too_long');
    expect(codes(post({ platform: 'telegram', format: 'text', body, media: [] }))).not.toContain(
      'body_too_long',
    );
  });
  it('checks media count, kind, mix, type, size, resolution, aspect and pixels', () => {
    expect(codes(post({ media: [] }))).toContain('media_required');
    expect(codes(post({ platform: 'x', media: [img(), img(), img(), img(), img()] }))).toContain(
      'too_many_media',
    );
    expect(codes(post({ platform: 'x', media: [img(), vid()] }))).toContain('media_mixed');
    expect(codes(post({ media: [img({ mime: 'image/png' })] }))).toContain('media_type_unsupported');
    expect(codes(post({ media: [img({ bytes: 9 * 1024 * 1024 })] }))).toContain('media_too_large');
    expect(codes(post({ media: [img({ width: 200, height: 200 })] }))).toContain('media_resolution_low');
    expect(codes(post({ media: [img({ width: 1080, height: 1920 })] }))).toContain('media_aspect');
    expect(codes(post({ platform: 'linkedin', media: [img({ width: 7000, height: 6000 })] }))).toContain(
      'media_too_many_pixels',
    );
    expect(codes(post({ platform: 'telegram', media: [img({ width: 6000, height: 5000 })] }))).toContain(
      'media_dimensions_sum',
    );
    expect(codes(post({ platform: 'google_business', media: [vid()] }))).toContain('media_kind_unsupported');
    expect(codes(post({ platform: 'linkedin', format: 'video', media: [vid({ bytes: 10 })] }))).toContain(
      'media_too_small_file',
    );
  });
  it('checks video duration and frame rate, per format', () => {
    expect(codes(post({ format: 'reel', media: [vid({ durationMs: 2000 })] }))).toContain('video_duration');
    expect(codes(post({ format: 'reel', media: [vid({ fps: 15 })] }))).toContain('video_fps');
    expect(
      codes(post({ platform: 'facebook', format: 'reel', media: [vid({ durationMs: 120_000 })] })),
    ).toContain('video_duration');
    expect(
      codes(post({ platform: 'facebook', format: 'video', media: [vid({ durationMs: 120_000 })] })),
    ).not.toContain('video_duration');
    expect(codes(post({ format: 'reel', media: [vid({ durationMs: undefined })] }))).toContain(
      'video_duration_unknown',
    );
  });
  it('warns on unknown dimensions and very large X videos; tips on missing alt text; blocks placeholders', () => {
    const p = post({
      media: [img({ width: undefined, height: undefined, altText: undefined, isPlaceholder: true })],
    });
    const is = checkLimits(p);
    expect(is.find((i) => i.code === 'media_dimensions_unknown')?.severity).toBe('warning');
    expect(is.find((i) => i.code === 'alt_text_missing')?.severity).toBe('tip');
    expect(is.find((i) => i.code === 'placeholder_media')?.severity).toBe('blocker');
    expect(codes(post({ platform: 'x', format: 'video', media: [vid()] }))).toContain(
      'media_resolution_high',
    );
  });
  it('requires titles where the platform does', () => {
    expect(codes(post({ platform: 'youtube', format: 'video', media: [vid()], title: '' }))).toContain(
      'title_required',
    );
    expect(
      codes(post({ platform: 'youtube', format: 'video', media: [vid()], title: 't'.repeat(101) })),
    ).toContain('title_too_long');
  });
  it('gives every message in English and French', () => {
    for (const i of checkLimits(post({ body: 'x'.repeat(3000), media: [] }))) {
      expect(i.message.en.length).toBeGreaterThan(5);
      expect(i.message.fr.length).toBeGreaterThan(5);
    }
  });
});

describe('adaptation', () => {
  it('appends missing hashtags once and puts links where the platform wants them', () => {
    const m = {
      body: 'Fresh #ndole today',
      hashtags: ['ndole', '#Buea'],
      link: 'https://mboa.example/menu',
      media: [],
    };
    const ig = defaultAdapt('instagram', m);
    expect(ig.body).toBe('Fresh #ndole today\n\n#Buea\n\nhttps://mboa.example/menu');
    expect(ig.link).toBeUndefined();
    const fb = defaultAdapt('facebook', m);
    expect(fb.link).toBe('https://mboa.example/menu');
    expect(fb.format).toBe('link');
    expect(sameText(' a  b ', 'a b')).toBe(true);
  });
});

describe('registry', () => {
  it('registers one connector per platform with consistent metadata', () => {
    for (const p of PLATFORMS) {
      const c = connector(p);
      expect(c.id).toBe(p);
      expect(c.capabilities.maxMedia).toBeGreaterThan(0);
      expect(c.capabilities.formats.length).toBeGreaterThan(0);
    }
    expect(Object.keys(CONNECTORS)).toHaveLength(11);
    expect(isPlatform('x')).toBe(true);
    expect(isPlatform('reddit')).toBe(false);
  });
  it('builds OAuth URLs with state and PKCE where supported', () => {
    for (const p of PLATFORMS) {
      const c = connector(p);
      if (c.connectFlow === 'manual') {
        expect(() => c.authorizeUrl('s', 'c', TEST_APP)).toThrow(ConnectorError);
        continue;
      }
      const u = new URL(c.authorizeUrl('state-123', 'challenge-abc', TEST_APP));
      expect(u.protocol).toBe('https:');
      expect(u.searchParams.get('state')).toBe('state-123');
      expect(u.toString()).toContain(encodeURIComponent(TEST_APP.redirectUri));
      expect(u.toString()).not.toContain(TEST_APP.clientSecret);
    }
  });
});

describe('errors and HTTP', () => {
  it('maps status codes and Retry-After headers', () => {
    expect(kindFromStatus(401)).toBe('auth');
    expect(kindFromStatus(403)).toBe('permission');
    expect(kindFromStatus(429)).toBe('rate_limit');
    expect(kindFromStatus(502)).toBe('platform');
    expect(kindFromStatus(400)).toBe('validation');
    const now = Date.parse('2026-12-09T00:00:00Z');
    expect(retryAfterFrom(new Headers({ 'retry-after': '30' }), now)).toBe(30_000);
    expect(retryAfterFrom(new Headers({ 'retry-after': 'Wed, 09 Dec 2026 00:01:00 GMT' }), now)).toBe(60_000);
    expect(retryAfterFrom(new Headers({ 'x-rate-limit-reset': String(now / 1000 + 10) }), now)).toBe(10_000);
    expect(retryAfterFrom(new Headers(), now)).toBeUndefined();
    const e = new ConnectorError('x', 'auth', 'bad');
    expect(e.retryable).toBe(false);
    expect(e.channelHealth).toBe('reconnect_needed');
    expect(e.toJSON()).toMatchObject({ kind: 'auth', platform: 'x' });
    expect(new ConnectorError('x', 'network', 'n').retryable).toBe(true);
    expect(new ConnectorError('x', 'validation', 'v').channelHealth).toBeUndefined();
  });
  it('redacts secrets in URLs and marks failed writes as ambiguous', async () => {
    expect(redactUrl('https://a.test/x?access_token=SECRET&b=1&client_secret=S2')).toBe(
      'https://a.test/x?access_token=***&b=1&client_secret=***',
    );
    const f = new FixtureFetch([{ url: 'a.test', networkError: 'socket hang up' }]);
    const ctx = { fetch: f.fetch, app: TEST_APP, media: new MemoryMedia() };
    await expect(call('x', ctx, 'https://a.test/x?access_token=SECRET', { json: {} })).rejects.toMatchObject({
      kind: 'network',
      ambiguous: true,
    });
    await expect(call('x', ctx, 'https://a.test/x')).rejects.toMatchObject({ ambiguous: false });
    const g = new FixtureFetch([
      { url: 'b.test/text', status: 500, text: 'down' },
      { url: 'b.test/badjson', status: 200, text: '{oops', headers: { 'content-type': 'application/json' } },
    ]);
    const ctx2 = { ...ctx, fetch: g.fetch };
    await expect(call('x', ctx2, 'https://b.test/text')).rejects.toMatchObject({
      kind: 'platform',
      httpStatus: 500,
    });
    expect((await call('x', ctx2, 'https://b.test/badjson')).data).toBe('{oops');
    expect(expiresAt(60, new Date(0))).toBe('1970-01-01T00:01:00.000Z');
    expect(expiresAt(undefined, new Date(0))).toBeUndefined();
  });
});

describe('webhook verification', () => {
  const raw = Buffer.from('{"object":"page","entry":[{"id":"pg1","time":1,"changes":[{"field":"feed"}]}]}');
  it('verifies Meta signatures and the subscribe handshake', () => {
    const sig = 'sha256=' + createHmac('sha256', 'app-secret').update(raw).digest('hex');
    expect(verifyMetaSignature(raw, sig, 'app-secret')).toBe(true);
    expect(verifyMetaSignature(raw, sig, 'other')).toBe(false);
    expect(verifyMetaSignature(raw, undefined, 'app-secret')).toBe(false);
    expect(
      metaHandshake({ 'hub.mode': 'subscribe', 'hub.verify_token': 'vt', 'hub.challenge': '42' }, 'vt'),
    ).toBe('42');
    expect(
      metaHandshake({ 'hub.mode': 'subscribe', 'hub.verify_token': 'no', 'hub.challenge': '42' }, 'vt'),
    ).toBeNull();
    const ev = metaEvents(JSON.parse(raw.toString()), raw);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ provider: 'meta', account: 'pg1', kind: 'page.feed' });
    expect(metaEvents(JSON.parse(raw.toString()), raw)[0]!.eventId).toBe(ev[0]!.eventId);
    expect(metaEvents({}, raw)).toEqual([]);
  });
  it('verifies Telegram secret tokens and TikTok signatures with a time window', () => {
    expect(verifyTelegramSecret('s3cret', 's3cret')).toBe(true);
    expect(verifyTelegramSecret('nope', 's3cret')).toBe(false);
    expect(verifyTelegramSecret(undefined, 's3cret')).toBe(false);
    const t = 1_800_000_000;
    const s = createHmac('sha256', 'ck').update(`${t}.${raw.toString()}`).digest('hex');
    expect(verifyTikTokSignature(raw, `t=${t},s=${s}`, 'ck', t * 1000)).toBe(true);
    expect(verifyTikTokSignature(raw, `t=${t},s=${s}`, 'ck', (t + 600) * 1000)).toBe(false);
    expect(verifyTikTokSignature(raw, `t=${t},s=bad`, 'ck', t * 1000)).toBe(false);
    expect(verifyTikTokSignature(raw, undefined, 'ck')).toBe(false);
  });
});
