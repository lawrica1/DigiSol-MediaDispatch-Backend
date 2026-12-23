/**
 * Social search optimisation: people search inside TikTok, Instagram, YouTube and LinkedIn. A caption is scored on
 * what those searches read: the key phrase early, a sensible number of hashtags, length, place, alt text, a clear ask.
 */
export interface SocialCheck {
  id: string;
  ok: boolean;
  /** points this check is worth */
  weight: number;
}

const HASHTAG_RANGE: Record<string, [number, number]> = {
  instagram: [3, 5],
  tiktok: [3, 6],
  x: [0, 2],
  threads: [0, 3],
  linkedin: [2, 4],
  facebook: [0, 3],
  youtube: [2, 5],
  pinterest: [2, 5],
};
const FIRST_CHARS: Record<string, number> = {
  instagram: 125,
  tiktok: 100,
  x: 100,
  threads: 100,
  linkedin: 150,
  facebook: 125,
  youtube: 100,
  pinterest: 100,
};
const CTA =
  /\b(order|book|call|visit|shop|buy|join|sign up|learn more|dm us|whatsapp|commandez|réservez|appelez|visitez|achetez|écrivez|rejoignez)\b/i;

export function scoreCaption(p: {
  caption: string;
  platform: string;
  keyword: string;
  altText?: string | undefined;
  location?: string | undefined;
}) {
  const text = p.caption;
  const kw = p.keyword.trim().toLowerCase();
  const tags = text.match(/(^|\s)#[\p{L}\p{N}_]+/gu)?.length ?? 0;
  const [lo, hi] = HASHTAG_RANGE[p.platform] ?? [0, 5];
  const first = FIRST_CHARS[p.platform] ?? 125;
  const checks: SocialCheck[] = [
    { id: 'keyword_early', ok: !!kw && text.slice(0, first).toLowerCase().includes(kw), weight: 30 },
    { id: 'keyword_present', ok: !!kw && text.toLowerCase().includes(kw), weight: 10 },
    { id: 'hashtag_count', ok: tags >= lo && tags <= hi, weight: 15 },
    {
      id: 'keyword_hashtag',
      ok:
        !!kw &&
        // nosemgrep -- reviewed: the keyword is escaped, so it is matched as plain text
        new RegExp(
          `#${kw.replace(/\s+/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`,
          'iu',
        ).test(text),
      weight: 10,
    },
    { id: 'call_to_action', ok: CTA.test(text), weight: 10 },
    {
      id: 'place_named',
      ok: !!p.location && text.toLowerCase().includes(p.location.toLowerCase()),
      weight: 10,
    },
    { id: 'alt_text', ok: !!p.altText && p.altText.trim().length >= 10, weight: 10 },
    { id: 'readable_length', ok: text.length >= 40 && text.length <= 2200, weight: 5 },
  ];
  const score = checks.reduce((s, c) => s + (c.ok ? c.weight : 0), 0);
  return { score, checks, hashtags: tags, hashtagRange: [lo, hi] as const };
}
