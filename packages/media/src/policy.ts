import { fileTypeFromBuffer } from 'file-type';

export type MediaKind = 'image' | 'video' | 'audio' | 'document';

/** What the Media Library accepts, by real (sniffed) type. SVG is accepted only to be turned into PNG. */
export const ACCEPTED: Record<string, { kind: MediaKind; ext: string }> = {
  'image/jpeg': { kind: 'image', ext: 'jpg' },
  'image/png': { kind: 'image', ext: 'png' },
  'image/webp': { kind: 'image', ext: 'webp' },
  'image/svg+xml': { kind: 'image', ext: 'png' },
  'video/mp4': { kind: 'video', ext: 'mp4' },
  'video/quicktime': { kind: 'video', ext: 'mov' },
  'video/webm': { kind: 'video', ext: 'webm' },
  'audio/mpeg': { kind: 'audio', ext: 'mp3' },
  'audio/wav': { kind: 'audio', ext: 'wav' },
  'audio/x-m4a': { kind: 'audio', ext: 'm4a' },
  'audio/mp4': { kind: 'audio', ext: 'm4a' },
  'audio/ogg': { kind: 'audio', ext: 'ogg' },
  'application/pdf': { kind: 'document', ext: 'pdf' },
};

/** Size limits per kind (bytes). clamd's StreamMaxLength is set above the largest. */
export const MAX_BYTES: Record<MediaKind, number> = {
  image: 25 * 1024 * 1024,
  video: 300 * 1024 * 1024,
  audio: 50 * 1024 * 1024,
  document: 25 * 1024 * 1024,
};

export function kindOfDeclared(mime: string): MediaKind | null {
  return ACCEPTED[mime]?.kind ?? null;
}

const SVG = /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i;

/**
 * The real type from the first bytes. Browsers' declared types are not trusted: a file must sniff to an accepted
 * type of the same kind as declared. Returns null when the content is not an accepted type.
 */
export async function sniff(head: Buffer): Promise<{ mime: string; kind: MediaKind; ext: string } | null> {
  const ft = await fileTypeFromBuffer(head);
  let mime = ft?.mime as string | undefined;
  if (mime === 'audio/vnd.wave' || mime === 'audio/x-wav') mime = 'audio/wav';
  if (mime === 'video/x-m4v') mime = 'video/mp4';
  // nosemgrep -- reviewed: SVG runs only on the first 8 KB of an upload (uploads.ts sniffs 8192 bytes)
  if ((!mime || mime === 'application/xml' || mime === 'text/xml') && SVG.test(head.toString('utf8')))
    mime = 'image/svg+xml';
  if (!mime) return null;
  const a = ACCEPTED[mime];
  return a ? { mime, ...a } : null;
}

/** Storage-safe original file name (kept for display only; storage keys never use it). */
export function cleanName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? 'file';
  return (
    base
      .normalize('NFKC')
      // eslint-disable-next-line no-control-regex -- control characters are exactly what file names must lose
      .replace(/[\u0000-\u001f\u007f<>:"|?*]+/g, '')
      .trim()
      .slice(0, 160) || 'file'
  );
}
