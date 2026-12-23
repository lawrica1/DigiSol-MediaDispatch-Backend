import { daysInMonth, DEFAULT_TZ, localParts, zonedTime } from './time.js';

/** Recurring posts (Calendar & Scheduler › Recurring Posts): a small, explicit rule instead of free-form RRULE text. */
export interface RecurrenceRule {
  freq: 'daily' | 'weekly' | 'monthly';
  /** Every n days / weeks / months (1-12). */
  interval: number;
  /** Weekly: days of the week (0 = Sunday). */
  weekdays?: number[];
  /** Monthly: day of the month (1-31, clamped to the month's last day). */
  monthDay?: number;
  /** Local time, HH:MM, in `tz`. */
  time: string;
  tz?: string;
  /** First date the rule may run (YYYY-MM-DD, local). */
  start: string;
  /** Last date (inclusive) or a maximum number of runs. */
  until?: string;
  count?: number;
}

export function validateRule(r: RecurrenceRule): string[] {
  const errs: string[] = [];
  if (!Number.isInteger(r.interval) || r.interval < 1 || r.interval > 12) errs.push('interval');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(r.time)) errs.push('time');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.start)) errs.push('start');
  if (r.until && (!/^\d{4}-\d{2}-\d{2}$/.test(r.until) || r.until < r.start)) errs.push('until');
  if (r.count !== undefined && (!Number.isInteger(r.count) || r.count < 1 || r.count > 500))
    errs.push('count');
  if (
    r.freq === 'weekly' &&
    (!r.weekdays?.length || r.weekdays.some((d) => !Number.isInteger(d) || d < 0 || d > 6))
  )
    errs.push('weekdays');
  if (r.freq === 'monthly' && (!r.monthDay || r.monthDay < 1 || r.monthDay > 31)) errs.push('monthDay');
  return errs;
}

const dayNumber = (y: number, m: number, d: number) => Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);

/**
 * The next run strictly after `after`, or null when the rule has ended (`until` passed or `runsSoFar` reached `count`).
 * Weeks are counted from the week (Sunday start) of `start`; months from the month of `start`.
 */
export function nextRun(r: RecurrenceRule, after: Date, runsSoFar = 0): Date | null {
  if (validateRule(r).length) return null;
  if (r.count !== undefined && runsSoFar >= r.count) return null;
  const tz = r.tz ?? DEFAULT_TZ;
  const [hh, mm] = r.time.split(':').map(Number) as [number, number];
  const [sy, sm, sd] = r.start.split('-').map(Number) as [number, number, number];
  const startDay = dayNumber(sy, sm, sd);
  const startWeek = Math.floor((startDay + 4) / 7); // 1970-01-01 was a Thursday
  const now = localParts(after, tz);
  let day = Math.max(startDay, dayNumber(now.year, now.month, now.day));
  for (let i = 0; i < 800; i++, day++) {
    const d = new Date(day * 86_400_000);
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth() + 1;
    const dd = d.getUTCDate();
    const iso = d.toISOString().slice(0, 10);
    if (r.until && iso > r.until) return null;
    let ok: boolean;
    if (r.freq === 'daily') ok = (day - startDay) % r.interval === 0;
    else if (r.freq === 'weekly')
      ok = r.weekdays!.includes(d.getUTCDay()) && (Math.floor((day + 4) / 7) - startWeek) % r.interval === 0;
    else {
      const months = (y - sy) * 12 + (m - sm);
      ok = months % r.interval === 0 && dd === Math.min(r.monthDay!, daysInMonth(y, m));
    }
    if (!ok) continue;
    const at = zonedTime(y, m, dd, hh, mm, tz);
    if (at.getTime() > after.getTime()) return at;
  }
  return null;
}

/** The next `n` runs (for the preview list). */
export function upcomingRuns(r: RecurrenceRule, from: Date, n: number, runsSoFar = 0): Date[] {
  const out: Date[] = [];
  let cur = from;
  while (out.length < n) {
    const next = nextRun(r, cur, runsSoFar + out.length);
    if (!next) break;
    out.push(next);
    cur = next;
  }
  return out;
}
