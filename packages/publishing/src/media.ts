import type { MediaItem, MediaReader } from '@md/connectors';

export interface AssetRow {
  id: string;
  kind: string;
  mime: string;
  bytes: bigint | number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  storageKey: string;
  altText: string | null;
  isPlaceholder: boolean;
}

/**
 * Builds the URL a platform fetches. In 3.2 media is served from MEDIA_PUBLIC_BASE_URL + storage key; sub-phase
 * 3.3 replaces this with short-lived presigned R2 URLs from the Media Library.
 */
export function toMediaItem(a: AssetRow, baseUrl: string, altOverride?: string | null): MediaItem {
  const item: MediaItem = {
    id: a.id,
    kind: a.kind === 'video' ? 'video' : a.kind === 'image' ? 'image' : 'document',
    mime: a.mime,
    bytes: Number(a.bytes),
    url: new URL(
      a.storageKey.replace(/^demo\/[^/]+\//, ''),
      baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`,
    ).toString(),
    isPlaceholder: a.isPlaceholder,
  };
  if (a.width) item.width = a.width;
  if (a.height) item.height = a.height;
  if (a.durationMs) item.durationMs = a.durationMs;
  const alt = altOverride ?? a.altText;
  if (alt) item.altText = alt;
  return item;
}

/** Signs a short-lived GET for a storage key (Media Library storage, R2 in production). */
export type PresignGet = (key: string, expiresS: number) => Promise<string>;

/**
 * The media item with a fetchable URL: demo media (3.2 sandbox) from MEDIA_PUBLIC_BASE_URL, everything uploaded to
 * the Media Library through a presigned GET that lives long enough for a platform to fetch it (6 hours).
 */
export async function resolveMediaItem(
  a: AssetRow,
  baseUrl: string,
  presign: PresignGet | undefined,
  altOverride?: string | null,
  expiresS = 6 * 3600,
): Promise<MediaItem> {
  const item = toMediaItem(a, baseUrl, altOverride);
  if (presign && !a.storageKey.startsWith('demo/')) item.url = await presign(a.storageKey, expiresS);
  return item;
}

/** Streams media over HTTPS and re-chunks it to the size a platform wants. */
export class HttpMediaReader implements MediaReader {
  constructor(private readonly fetchFn: typeof fetch = fetch) {}
  async *chunks(item: MediaItem, size: number): AsyncIterable<Uint8Array> {
    const res = await this.fetchFn(item.url, { signal: AbortSignal.timeout(300_000) });
    if (!res.ok || !res.body) throw new Error(`media ${item.id} not readable: HTTP ${res.status}`);
    let buf = new Uint8Array(0);
    for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
      const next = new Uint8Array(buf.length + part.length);
      next.set(buf);
      next.set(part, buf.length);
      buf = next;
      while (buf.length >= size) {
        yield buf.slice(0, size);
        buf = buf.slice(size);
      }
    }
    if (buf.length) yield buf;
  }
}
