/** Mapping between stored post versions and the connector's AdaptedPost. */
import type { AdaptedPost, MediaItem, PlatformId, PostFormat } from '@md/connectors';

/** `post_versions.options` JSON: the adapted shape plus the platform's own settings. */
export interface VersionOptions {
  format: PostFormat;
  title?: string;
  link?: string;
  /** Per-media alt text overrides, by media asset id. */
  alt?: Record<string, string>;
  settings: Record<string, unknown>;
}

export function readOptions(raw: unknown): VersionOptions {
  const o = (raw ?? {}) as Partial<VersionOptions>;
  return {
    format: o.format ?? 'text',
    settings: o.settings ?? {},
    ...(o.title ? { title: o.title } : {}),
    ...(o.link ? { link: o.link } : {}),
    ...(o.alt ? { alt: o.alt } : {}),
  };
}

export function versionToPost(
  v: { platform: string; body: string; options: unknown },
  media: MediaItem[],
): AdaptedPost {
  const o = readOptions(v.options);
  const post: AdaptedPost = {
    platform: v.platform as PlatformId,
    format: o.format,
    body: v.body,
    media,
    options: o.settings,
  };
  if (o.title) post.title = o.title;
  if (o.link) post.link = o.link;
  return post;
}

export function postToOptions(p: AdaptedPost, alt?: Record<string, string>): VersionOptions {
  return {
    format: p.format,
    settings: p.options,
    ...(p.title ? { title: p.title } : {}),
    ...(p.link ? { link: p.link } : {}),
    ...(alt ? { alt } : {}),
  };
}

/** Version-specific media replace the master's media; otherwise the master's media are used, in order. */
export function pickMedia<T extends { postVersionId: string | null; position: number }>(
  rows: T[],
  versionId: string,
): T[] {
  const own = rows.filter((r) => r.postVersionId === versionId);
  const chosen = own.length ? own : rows.filter((r) => r.postVersionId === null);
  return [...chosen].sort((a, b) => a.position - b.position);
}
