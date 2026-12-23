/** Retry policy (SDD): exponential backoff with full jitter, at most 8 attempts within 24 hours. */
export const MAX_ATTEMPTS = 8;
export const RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
const BASE_MS = 30_000;
const CAP_MS = 6 * 60 * 60 * 1000;
const FLOOR_MS = 5_000;

/** Delay before attempt `attempt + 1`. `retryAfterMs` from the platform wins when it is longer. */
export function backoffMs(
  attempt: number,
  retryAfterMs?: number,
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(CAP_MS, BASE_MS * 2 ** Math.max(0, attempt - 1));
  const jittered = Math.max(FLOOR_MS, Math.floor(random() * ceiling));
  return Math.max(jittered, retryAfterMs ?? 0);
}

/** May the job try again? Counts real attempts (processing checks do not count) and the 24-hour window. */
export function canRetry(attempt: number, firstAttemptAt: Date, nextRunAt: Date): boolean {
  return attempt < MAX_ATTEMPTS && nextRunAt.getTime() - firstAttemptAt.getTime() <= RETRY_WINDOW_MS;
}

/** X pay-per-use cost of one post (docs.x.com pricing, checked 2026-12-09). */
export function xCostUsd(body: string): number {
  return /\bhttps?:\/\//i.test(body) ? 0.2 : 0.015;
}
