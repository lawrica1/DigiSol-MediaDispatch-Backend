/**
 * Best-time suggestions (Calendar & Scheduler › Best-Time Suggestions). Learned from the workspace's own results once
 * there is enough data; before that, a stated starting point that the screen labels as such.
 */

export interface PostResult {
  /** Local weekday (0 = Sunday) and hour (0-23) the post went out. */
  weekday: number;
  hour: number;
  engagements: number;
  views: number;
}

export interface Suggestion {
  weekday: number;
  hour: number;
  /** Engagement rate (engagements / views) for learned slots; null for the starting point. */
  rate: number | null;
  posts: number;
  source: 'learned' | 'starting_point';
}

/** Posts needed before suggestions are learned rather than the starting point. */
export const MIN_POSTS = 20;
/** Posts needed in one slot before it can be suggested. */
export const MIN_PER_SLOT = 3;

/** Starting point for Cameroon audiences: weekday lunch and evening, weekend late morning and evening. */
const START: [number, number][] = [
  [2, 12],
  [2, 19],
  [3, 19],
  [4, 12],
  [4, 20],
  [6, 11],
  [0, 18],
];

export function bestTimes(results: PostResult[], top = 5): Suggestion[] {
  if (results.length < MIN_POSTS)
    return START.slice(0, top).map(([weekday, hour]) => ({
      weekday,
      hour,
      rate: null,
      posts: 0,
      source: 'starting_point',
    }));
  const slots = new Map<string, { e: number; v: number; n: number; weekday: number; hour: number }>();
  for (const r of results) {
    if (r.weekday < 0 || r.weekday > 6 || r.hour < 0 || r.hour > 23 || r.views <= 0) continue;
    const k = `${r.weekday}:${r.hour}`;
    const s = slots.get(k) ?? { e: 0, v: 0, n: 0, weekday: r.weekday, hour: r.hour };
    s.e += Math.max(0, r.engagements);
    s.v += r.views;
    s.n += 1;
    slots.set(k, s);
  }
  return [...slots.values()]
    .filter((s) => s.n >= MIN_PER_SLOT)
    .map((s) => ({
      weekday: s.weekday,
      hour: s.hour,
      rate: s.e / s.v,
      posts: s.n,
      source: 'learned' as const,
    }))
    .sort((a, b) => b.rate! - a.rate! || b.posts - a.posts || a.weekday - b.weekday || a.hour - b.hour)
    .slice(0, top);
}
