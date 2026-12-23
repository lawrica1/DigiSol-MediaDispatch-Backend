/** Text measuring shared by connectors and Preflight. */

const URL_RE = /\bhttps?:\/\/[^\s<>"']+/giu;
const HASHTAG_RE = /(^|[^\p{L}\p{N}_&])#([\p{L}\p{N}_]+)/gu;
const MENTION_RE = /(^|[^\p{L}\p{N}_])@([A-Za-z0-9_.]{1,30})/gu;

export function codePoints(s: string): number {
  return [...s].length;
}

export function hashtags(s: string): string[] {
  return [...s.matchAll(HASHTAG_RE)].map((m) => m[2]!);
}

export function mentions(s: string): string[] {
  return [...s.matchAll(MENTION_RE)].map((m) => m[2]!);
}

export function urls(s: string): string[] {
  return [...s.matchAll(URL_RE)].map((m) => m[0]);
}

/**
 * X counts "weighted" characters: most Latin, Cyrillic and general punctuation weigh 1, other characters
 * (CJK, emoji) weigh 2, and every URL counts as 23 after t.co wrapping.
 */
export function xWeightedLength(s: string): number {
  let n = 0;
  const withoutUrls = s.replace(URL_RE, () => {
    n += 23;
    return '';
  });
  for (const ch of withoutUrls) {
    const cp = ch.codePointAt(0)!;
    const light =
      cp <= 4351 || (cp >= 8192 && cp <= 8205) || (cp >= 8208 && cp <= 8223) || (cp >= 8242 && cp <= 8247);
    n += light ? 1 : 2;
  }
  return n;
}

/** Cuts text to `max` units on a word boundary when possible and adds an ellipsis. */
export function truncate(s: string, max: number, measure: (t: string) => number = codePoints): string {
  if (measure(s) <= max) return s;
  const chars = [...s];
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measure(chars.slice(0, mid).join('') + '…') <= max) lo = mid;
    else hi = mid - 1;
  }
  let cut = chars.slice(0, lo).join('');
  const space = cut.lastIndexOf(' ');
  if (space > cut.length * 0.7) cut = cut.slice(0, space);
  return cut.trimEnd() + '…';
}

/** Keeps the first `max` hashtags and removes the rest (with the space before them). */
export function keepHashtags(s: string, max: number): string {
  let seen = 0;
  return s
    .replace(HASHTAG_RE, (m, pre: string) => (++seen <= max ? m : pre))
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export function keepMentions(s: string, max: number): string {
  let seen = 0;
  return s
    .replace(MENTION_RE, (m, pre: string, name: string) => (++seen <= max ? m : `${pre}${name}`))
    .trim();
}

export function firstLine(s: string): string {
  return (s.split(/\r?\n/).find((l) => l.trim()) ?? '').trim();
}
