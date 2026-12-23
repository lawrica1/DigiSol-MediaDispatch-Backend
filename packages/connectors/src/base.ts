import { ConnectorError } from './errors.js';
import { checkLimits } from './rules.js';
import { hashtags } from './text.js';
import type { AdaptedPost, HealthResult, Issue, MasterInput, PlatformId, PostFormat } from './types.js';

/** Platforms that have their own link field; elsewhere the link is appended to the text. */
const LINK_FIELD: ReadonlySet<PlatformId> = new Set(['facebook', 'linkedin', 'pinterest', 'google_business']);

/** Default adaptation: append missing hashtags, place the link, choose a format from the media. */
export function defaultAdapt(
  platform: PlatformId,
  master: MasterInput,
  options: Record<string, unknown> = {},
  formatFor?: (m: MasterInput) => PostFormat,
): AdaptedPost {
  let body = master.body.trim();
  const present = new Set(hashtags(body).map((h) => h.toLowerCase()));
  const missing = (master.hashtags ?? [])
    .map((h) => h.replace(/^#/, ''))
    .filter((h) => h && !present.has(h.toLowerCase()));
  if (missing.length) body = `${body}\n\n${missing.map((h) => `#${h}`).join(' ')}`.trim();

  let link = master.link?.trim() || undefined;
  if (link && !LINK_FIELD.has(platform)) {
    if (!body.includes(link)) body = `${body}\n\n${link}`.trim();
    link = undefined;
  }
  const post: AdaptedPost = {
    platform,
    format: formatFor ? formatFor(master) : defaultFormat(master),
    body,
    media: master.media,
    options,
  };
  if (master.title) post.title = master.title;
  if (link) post.link = link;
  return post;
}

export function defaultFormat(m: MasterInput): PostFormat {
  if (m.media.some((x) => x.kind === 'video')) return m.media.length > 1 ? 'carousel' : 'video';
  if (m.media.length > 1) return 'carousel';
  if (m.media.length === 1) return 'image';
  return m.link ? 'link' : 'text';
}

/** Generic limits plus the connector's own rules. */
export function validateWith(post: AdaptedPost, extra: (p: AdaptedPost) => Issue[] = () => []): Issue[] {
  return [...checkLimits(post), ...extra(post)];
}

/** Throws a non-retryable validation error: used when `publish` is called on a post Preflight should have blocked. */
export function assertPublishable(post: AdaptedPost, issues: Issue[]): void {
  const blockers = issues.filter((i) => i.severity === 'blocker');
  if (blockers.length) {
    throw new ConnectorError(
      post.platform,
      'validation',
      `preflight blockers: ${blockers.map((b) => b.code).join(', ')}`,
    );
  }
}

export function opt<T>(post: AdaptedPost, key: string): T | undefined {
  return post.options[key] as T | undefined;
}

export function requireExtra(
  platform: PlatformId,
  extra: Record<string, string> | undefined,
  key: string,
): string {
  const v = extra?.[key];
  if (!v) throw new ConnectorError(platform, 'auth', `channel is missing ${key}; reconnect it`);
  return v;
}

/** Normalises text for "is this the post we already sent?" comparisons. */
export function sameText(a: string | undefined, b: string | undefined): boolean {
  const n = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
  return n(a) === n(b);
}

/** Runs a cheap authenticated call and maps a failure to a channel health state. */
export async function probeHealth(fn: () => Promise<unknown>): Promise<HealthResult> {
  try {
    await fn();
    return { health: 'connected' };
  } catch (e) {
    if (e instanceof ConnectorError && e.channelHealth) return { health: e.channelHealth, detail: e.message };
    throw e;
  }
}
