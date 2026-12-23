import { describe, expect, it } from 'vitest';
import {
  connector,
  measureBody,
  LIMITS,
  type AdaptedPost,
  type FixAction,
  type MediaItem,
} from '@md/connectors';
import { applyFix, fixLabel, preflight, similarity, type PreflightContext } from './index.js';

const now = new Date('2026-12-09T10:00:00Z');
const ok: PreflightContext = { channel: { health: 'connected' }, now };
const jpg: MediaItem = {
  id: 'i',
  kind: 'image',
  mime: 'image/jpeg',
  bytes: 1000,
  width: 1080,
  height: 1080,
  url: 'https://m.test/i.jpg',
  altText: 'a',
};
const post = (o: Partial<AdaptedPost> = {}): AdaptedPost => ({
  platform: 'facebook',
  format: 'text',
  body: 'Fresh ndolé every Friday in Buea.',
  media: [],
  options: {},
  ...o,
});
const codes = (p: AdaptedPost, c: Partial<PreflightContext> = {}) =>
  preflight(p, { ...ok, ...c }).issues.map((i) => i.code);

describe('preflight', () => {
  it('passes a clean post and sorts blockers first', () => {
    const r = preflight(post(), ok);
    expect(r.ok).toBe(true);
    expect(r.counts.blocker).toBe(0);
    const bad = preflight(post({ platform: 'x', body: 'x'.repeat(300) + ' http://a.example' }), ok);
    expect(bad.ok).toBe(false);
    expect(bad.issues[0]!.severity).toBe('blocker');
    expect(bad.issues.at(-1)!.severity).not.toBe('blocker');
  });
  it('blocks broken channels and warns on throttling and outages', () => {
    expect(codes(post(), { channel: { health: 'reconnect_needed' } })).toContain('channel_reconnect');
    expect(codes(post(), { channel: { health: 'permission_missing' } })).toContain('channel_permission');
    expect(preflight(post(), { ...ok, channel: { health: 'rate_limited' } }).ok).toBe(true);
    expect(codes(post(), { channel: { health: 'platform_outage' } })).toContain('channel_outage');
    expect(codes(post(), { channel: { health: 'connected', scopes: ['pages_show_list'] } })).toContain(
      'scope_missing',
    );
    expect(
      codes(post(), { channel: { health: 'connected', scopes: [...connector('facebook').requiredScopes] } }),
    ).not.toContain('scope_missing');
  });
  it('checks token expiry against now and the scheduled time', () => {
    const soon = new Date(now.getTime() + 3 * 86_400_000).toISOString();
    expect(codes(post(), { channel: { health: 'connected', tokenExpiresAt: soon } })).toContain(
      'token_expiring',
    );
    expect(
      codes(post(), {
        channel: { health: 'connected', tokenExpiresAt: soon },
        runAt: new Date(now.getTime() + 5 * 86_400_000),
      }),
    ).toContain('token_expires_before_run');
    expect(
      codes(post(), { channel: { health: 'connected', tokenExpiresAt: '2027-06-01T00:00:00Z' } }),
    ).toEqual([]);
  });
  it('checks quota, X budget, timing and empty posts', () => {
    expect(codes(post(), { quota: { used: 50, max: 50, window: '24 h' } })).toContain('quota_reached');
    expect(codes(post({ platform: 'x' }), { xBudget: { spentUsd: 9.99, capUsd: 10 } })).toContain('x_budget');
    expect(codes(post({ platform: 'x' }), { xBudget: { spentUsd: 1, capUsd: 10 } })).not.toContain(
      'x_budget',
    );
    expect(codes(post(), { runAt: new Date(now.getTime() - 3_600_000) })).toContain('schedule_past');
    expect(codes(post(), { runAt: new Date(now.getTime() + 400 * 86_400_000) })).toContain('schedule_far');
    expect(codes(post({ body: '  ' }))).toContain('empty_post');
    expect(codes(post({ platform: 'whatsapp', format: 'handoff', body: '' }))).not.toContain('empty_post');
  });
  it('enforces Brand Kit banned words as whole words, case-insensitively', () => {
    expect(codes(post({ body: 'The CHEAPEST food' }), { brand: { bannedWords: ['cheapest'] } })).toContain(
      'brand_banned_word',
    );
    expect(
      codes(post({ body: 'Cheapestville market' }), { brand: { bannedWords: ['cheapest', ' '] } }),
    ).not.toContain('brand_banned_word');
    expect(codes(post({ title: 'Prix (bas)', body: 'ok' }), { brand: { bannedWords: ['(bas)'] } })).toContain(
      'brand_banned_word',
    );
  });
  it('flags ad-policy risks in English and French once per kind', () => {
    const r = preflight(
      post({
        body: 'This tea cures malaria. Ce thé guérit tout. Avant-après en photo. Lose 10 kg. Guaranteed returns! Devenez riche.',
      }),
      ok,
    );
    const kinds = r.issues.filter((i) => i.code === 'policy_risk').map((i) => i.params!.kind);
    expect(new Set(kinds)).toEqual(
      new Set([
        'health or cure claim',
        'before/after comparison',
        'weight-loss promise',
        'financial promise',
      ]),
    );
  });
  it('checks links', () => {
    expect(codes(post({ body: 'see http://mboa.example/menu' }))).toContain('link_insecure');
    expect(codes(post({ link: 'https://localhost' }))).toContain('link_malformed');
    expect(codes(post({ link: 'not a url' }))).toContain('link_malformed');
  });
  it('warns about near-duplicate posts', () => {
    expect(codes(post(), { recentBodies: ['Fresh ndolé every Friday in Buea!'] })).toContain(
      'duplicate_recent',
    );
    expect(codes(post(), { recentBodies: ['Completely different news about our new branch'] })).not.toContain(
      'duplicate_recent',
    );
    expect(similarity('', '')).toBe(1);
  });
  it('suggests AI labels on TikTok and YouTube', () => {
    expect(codes(post({ platform: 'youtube', format: 'video' }), { aiAssisted: true })).toContain(
      'ai_disclosure',
    );
    expect(
      codes(post({ platform: 'youtube', format: 'video', options: { aiGenerated: true } }), {
        aiAssisted: true,
      }),
    ).not.toContain('ai_disclosure');
  });
});

describe('auto-fixes', () => {
  const fixed = (p: AdaptedPost, f: FixAction['id']) => applyFix(p, f);
  it('each blocker fix removes its own blocker', () => {
    const cases: [AdaptedPost, string, FixAction['id']][] = [
      [post({ platform: 'x', body: 'word '.repeat(80) }), 'body_too_long', 'truncate_body'],
      [
        post({
          platform: 'instagram',
          format: 'image',
          media: [jpg],
          body: Array.from({ length: 35 }, (_, i) => `#t${i}`).join(' '),
        }),
        'too_many_hashtags',
        'trim_hashtags',
      ],
      [
        post({
          platform: 'instagram',
          format: 'image',
          media: [jpg],
          body: Array.from({ length: 25 }, (_, i) => `@u${i}`).join(' '),
        }),
        'too_many_mentions',
        'trim_mentions',
      ],
      [
        post({ platform: 'x', format: 'carousel', media: [jpg, jpg, jpg, jpg, jpg, jpg] }),
        'too_many_media',
        'drop_extra_media',
      ],
      [
        post({
          platform: 'youtube',
          format: 'video',
          body: 'My title\nrest',
          title: '',
          options: { madeForKids: false, paidPlacement: false, privacy: 'public' },
        }),
        'title_required',
        'title_from_body',
      ],
    ];
    for (const [p, code, f] of cases) {
      expect(codes(p)).toContain(code);
      expect(codes(fixed(p, f))).not.toContain(code);
      expect(fixLabel(f).fr.length).toBeGreaterThan(3);
    }
  });
  it('keeps YouTube descriptions under 5,000 bytes', () => {
    const p = post({ platform: 'youtube', format: 'video', body: 'é'.repeat(4900) });
    const f = fixed(p, 'truncate_body');
    expect(Buffer.byteLength(f.body, 'utf8')).toBeLessThanOrEqual(5000);
    expect(measureBody('youtube', f.body)).toBeLessThanOrEqual(LIMITS.youtube.text.max);
  });
  it('removes links and switches TikTok to inbox without touching the original', () => {
    const p = post({
      platform: 'x',
      body: 'Menu https://mboa.example/menu\n\n\n\nsee you',
      link: 'https://x',
    });
    const f = fixed(p, 'remove_link');
    expect(f.body).toBe('Menu\n\nsee you');
    expect(f.link).toBeUndefined();
    expect(p.link).toBe('https://x');
    const t = fixed(post({ platform: 'tiktok' }), 'switch_to_inbox');
    expect(t.options.mode).toBe('inbox');
    expect(fixLabel('switch_to_inbox').en).toContain('TikTok');
  });
});
