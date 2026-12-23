/**
 * Platform rules used by the connectors and by Preflight. Single source of truth: seeded into the
 * `platform_limits` table with the source URL and check date, and shown on Channels › Platform Limits.
 * Research and confidence notes: docs/research/PHASE-3.2-RESEARCH.md.
 */
import type { PlatformId, PostFormat } from './types.js';

export interface ImageRule {
  mimes: string[];
  maxBytes: number;
  minWidth?: number;
  minHeight?: number;
  /** width / height */
  minAspect?: number;
  maxAspect?: number;
  maxPixels?: number;
  /** Telegram: width + height must not exceed this. */
  maxSumWH?: number;
}

export interface VideoRule {
  mimes: string[];
  maxBytes: number;
  minBytes?: number;
  minSec: number;
  maxSec: number;
  minFps?: number;
  maxFps?: number;
  minWidth?: number;
  minHeight?: number;
  minAspect?: number;
  maxAspect?: number;
  /** Long edge above which the platform may reject (warning only). */
  softMaxLongEdge?: number;
}

export interface RateRule {
  max: number;
  window: '24h' | 'day' | 'minute';
  scope: 'channel' | 'app' | 'project';
  /** Our planning budget when lower than the platform cap (safety margin). */
  budget?: number;
  note: string;
}

export interface PlatformLimits {
  platform: PlatformId;
  checked: string;
  sources: string[];
  /** Body text limit; `measure: 'x'` uses X weighted counting. */
  text: { max: number; measure?: 'x' | 'codepoints'; maxWithMedia?: number };
  title?: { max: number; required: boolean };
  hashtags?: number;
  mentions?: number;
  media: {
    min: number;
    max: number;
    /** Can images and videos be mixed in one post? */
    mixed: boolean;
    image?: ImageRule;
    video?: VideoRule;
    /** Format-specific video rules (e.g. reels). */
    videoByFormat?: Partial<Record<PostFormat, VideoRule>>;
  };
  rates: RateRule[];
  costNote?: string;
  /** Plain-language rules surfaced on Platform Limits and in Preflight tips. */
  notes: string[];
}

const MB = 1024 * 1024;
const GB = 1024 * MB;
const CHECKED = '2026-12-09';

export const LIMITS: Record<PlatformId, PlatformLimits> = {
  facebook: {
    platform: 'facebook',
    checked: CHECKED,
    sources: [
      'https://developers.facebook.com/documentation/pages-api/posts',
      'https://developers.facebook.com/docs/video-api/guides/publishing',
      'https://developers.facebook.com/documentation/video-api/guides/reels-publishing',
    ],
    text: { max: 63_206 },
    media: {
      min: 0,
      max: 10,
      mixed: false,
      image: { mimes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'], maxBytes: 10 * MB },
      video: { mimes: ['video/mp4'], maxBytes: 10 * GB, minSec: 1, maxSec: 240 * 60 },
      videoByFormat: {
        reel: {
          mimes: ['video/mp4'],
          maxBytes: 1 * GB,
          minSec: 3,
          maxSec: 90,
          minFps: 24,
          maxFps: 60,
          minWidth: 540,
          minHeight: 960,
          minAspect: 0.5,
          maxAspect: 0.6,
        },
      },
    },
    rates: [{ max: 30, window: '24h', scope: 'channel', note: 'Reels published by API per Page' }],
    notes: [
      'Page posts only (personal profiles cannot be posted to by API).',
      'Reels must be vertical 9:16, 3–90 seconds.',
    ],
  },
  instagram: {
    platform: 'instagram',
    checked: CHECKED,
    sources: [
      'https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/media',
      'https://developers.facebook.com/documentation/instagram-platform/content-publishing',
    ],
    text: { max: 2_200 },
    hashtags: 30,
    mentions: 20,
    media: {
      min: 1,
      max: 20,
      mixed: true,
      image: { mimes: ['image/jpeg'], maxBytes: 8 * MB, minWidth: 320, minAspect: 0.8, maxAspect: 1.91 },
      video: {
        mimes: ['video/mp4', 'video/quicktime'],
        maxBytes: 300 * MB,
        minSec: 3,
        maxSec: 15 * 60,
        minFps: 23,
        maxFps: 60,
        minAspect: 0.01,
        maxAspect: 10,
        softMaxLongEdge: 1920,
      },
    },
    rates: [
      { max: 100, budget: 50, window: '24h', scope: 'channel', note: 'API-published posts per account' },
    ],
    notes: [
      'Business or Creator accounts only.',
      'Images must be JPEG.',
      'Reels cannot be part of a carousel.',
    ],
  },
  threads: {
    platform: 'threads',
    checked: CHECKED,
    sources: ['https://developers.facebook.com/docs/threads/posts'],
    text: { max: 500 },
    media: {
      min: 0,
      max: 20,
      mixed: true,
      image: { mimes: ['image/jpeg', 'image/png'], maxBytes: 8 * MB },
      video: { mimes: ['video/mp4', 'video/quicktime'], maxBytes: 1 * GB, minSec: 1, maxSec: 300 },
    },
    rates: [{ max: 250, window: '24h', scope: 'channel', note: 'API-published posts per profile' }],
    notes: ['Carousels need 2–20 items.'],
  },
  whatsapp: {
    platform: 'whatsapp',
    checked: CHECKED,
    sources: [
      'https://developers.facebook.com/docs/whatsapp/cloud-api/reference/media',
      'https://developers.facebook.com/docs/whatsapp/pricing',
    ],
    text: { max: 1_024 },
    media: {
      min: 0,
      max: 1,
      mixed: false,
      image: { mimes: ['image/jpeg', 'image/png'], maxBytes: 5 * MB },
      video: { mimes: ['video/mp4'], maxBytes: 16 * MB, minSec: 1, maxSec: 600 },
    },
    rates: [],
    notes: [
      'Broadcasts only to contacts who opted in, using an approved template.',
      'Status and Channels cannot be posted by API: MediaDispatch prepares a hand-off (download + open WhatsApp).',
    ],
  },
  x: {
    platform: 'x',
    checked: CHECKED,
    sources: [
      'https://docs.x.com/x-api/media/quickstart/best-practices',
      'https://docs.x.com/x-api/media/quickstart/media-upload-chunked',
      'https://docs.x.com/x-api/getting-started/pricing',
    ],
    text: { max: 280, measure: 'x' },
    media: {
      min: 0,
      max: 4,
      mixed: false,
      image: { mimes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'], maxBytes: 5 * MB },
      video: {
        mimes: ['video/mp4', 'video/quicktime'],
        maxBytes: 8 * GB,
        minSec: 0.5,
        maxSec: 20 * 60,
        maxFps: 60,
        minWidth: 32,
        minHeight: 32,
        minAspect: 1 / 3,
        maxAspect: 3,
        softMaxLongEdge: 1280,
      },
    },
    rates: [
      {
        max: 100,
        window: 'minute',
        scope: 'channel',
        note: 'Posts per user per 15 minutes (secondary source), budgeted as 100/min burst',
      },
    ],
    costNote: 'X charges about $0.015 per post and about $0.20 when the post contains a link.',
    notes: ['Up to 4 photos, or 1 GIF, or 1 video.'],
  },
  linkedin: {
    platform: 'linkedin',
    checked: CHECKED,
    sources: [
      'https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api',
      'https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/videos-api',
      'https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/multiimage-post-api',
    ],
    text: { max: 3_000 },
    media: {
      min: 0,
      max: 20,
      mixed: false,
      image: { mimes: ['image/jpeg', 'image/png', 'image/gif'], maxBytes: 20 * MB, maxPixels: 36_152_319 },
      video: { mimes: ['video/mp4'], maxBytes: 500 * MB, minBytes: 75 * 1024, minSec: 3, maxSec: 30 * 60 },
    },
    rates: [
      {
        max: 100,
        window: 'day',
        scope: 'channel',
        note: 'Development tier calls per member per day (secondary source)',
      },
    ],
    notes: [
      'Company Pages need the Community Management API product.',
      'Multi-image posts take 2–20 images.',
    ],
  },
  tiktok: {
    platform: 'tiktok',
    checked: CHECKED,
    sources: [
      'https://developers.tiktok.com/doc/content-posting-api-reference-direct-post',
      'https://developers.tiktok.com/doc/content-sharing-guidelines',
    ],
    text: { max: 2_200 },
    media: {
      min: 1,
      max: 1,
      mixed: false,
      video: {
        mimes: ['video/mp4', 'video/webm', 'video/quicktime'],
        maxBytes: 4 * GB,
        minSec: 3,
        maxSec: 10 * 60,
        minFps: 23,
        maxFps: 60,
        minWidth: 360,
        minHeight: 360,
      },
    },
    rates: [{ max: 15, window: 'day', scope: 'channel', note: 'Approximate posts per creator per day' }],
    notes: [
      'The creator must pick privacy and interaction settings for every post (no defaults).',
      'Until the app passes TikTok audit, posts are private-only: send to the TikTok inbox as a draft instead.',
    ],
  },
  youtube: {
    platform: 'youtube',
    checked: CHECKED,
    sources: [
      'https://developers.google.com/youtube/v3/docs/videos/insert',
      'https://developers.google.com/youtube/v3/guides/quota_and_compliance_audits',
    ],
    text: { max: 5_000 },
    title: { max: 100, required: true },
    media: {
      min: 1,
      max: 1,
      mixed: false,
      video: {
        mimes: ['video/mp4', 'video/quicktime', 'video/webm', 'video/x-msvideo', 'video/mpeg'],
        maxBytes: 256 * GB,
        minSec: 1,
        maxSec: 12 * 3600,
      },
    },
    rates: [{ max: 100, window: 'day', scope: 'project', note: 'videos.insert per API project per day' }],
    notes: [
      '“Made for kids” and paid product placement must be declared on every upload.',
      'Unverified API projects can only upload private videos.',
    ],
  },
  pinterest: {
    platform: 'pinterest',
    checked: CHECKED,
    sources: [
      'https://developers.pinterest.com/docs/api/v5/pins-create',
      'https://developers.pinterest.com/docs/reference/rate-limits/',
    ],
    text: { max: 800 },
    title: { max: 100, required: false },
    media: {
      min: 1,
      max: 1,
      mixed: false,
      image: { mimes: ['image/jpeg', 'image/png', 'image/webp'], maxBytes: 20 * MB },
      video: { mimes: ['video/mp4', 'video/quicktime'], maxBytes: 2 * GB, minSec: 4, maxSec: 15 * 60 },
    },
    rates: [
      { max: 300, window: 'day', scope: 'app', note: 'org_write under Trial access' },
      { max: 100, window: 'minute', scope: 'channel', note: 'org_write under Standard access' },
    ],
    notes: ['A board is required.', 'Under Trial access, Pins are visible only to their creator.'],
  },
  telegram: {
    platform: 'telegram',
    checked: CHECKED,
    sources: [
      'https://core.telegram.org/bots/api/methods/sendphoto',
      'https://core.telegram.org/bots/api/methods/sendmediagroup',
      'https://core.telegram.org/bots/faq',
    ],
    text: { max: 4_096, maxWithMedia: 1_024 },
    media: {
      min: 0,
      max: 10,
      mixed: true,
      image: {
        mimes: ['image/jpeg', 'image/png', 'image/webp'],
        maxBytes: 10 * MB,
        maxSumWH: 10_000,
        minAspect: 1 / 20,
        maxAspect: 20,
      },
      video: { mimes: ['video/mp4'], maxBytes: 50 * MB, minSec: 0, maxSec: 24 * 3600 },
    },
    rates: [{ max: 20, window: 'minute', scope: 'channel', note: 'Messages per group or channel' }],
    notes: ['The bot must be an admin of the channel or group.', 'Albums take 2–10 items.'],
  },
  google_business: {
    platform: 'google_business',
    checked: CHECKED,
    sources: [
      'https://developers.google.com/my-business/content/posts-data',
      'https://developers.google.com/my-business/reference/rest/v4/accounts.locations.localPosts',
    ],
    text: { max: 1_500 },
    title: { max: 58, required: false },
    media: {
      min: 0,
      max: 1,
      mixed: false,
      image: { mimes: ['image/jpeg', 'image/png'], maxBytes: 5 * MB, minWidth: 250, minHeight: 250 },
    },
    rates: [
      {
        max: 10,
        window: 'minute',
        scope: 'channel',
        note: 'Planning budget per location (default quota page not machine-readable)',
      },
    ],
    notes: [
      'Event posts need a title and dates; offers need dates.',
      'Product posts cannot be created by API.',
    ],
  },
};

export function limitsFor(p: PlatformId): PlatformLimits {
  return LIMITS[p];
}

/** Rows for the `platform_limits` table and the Platform Limits screen. */
export function limitRows() {
  return Object.values(LIMITS).map((l) => ({
    platform: l.platform,
    key: 'rules',
    value: l,
    sourceUrl: l.sources[0]!,
    checkedAt: l.checked,
  }));
}
