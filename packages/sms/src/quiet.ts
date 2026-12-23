/** Quiet hours: marketing SMS is held until the window ends, in the recipient's time zone (default Africa/Douala). */
export interface QuietHours {
  /** "21:00" */
  start: string;
  /** "08:00" */
  end: string;
  tz: string;
}

export const DEFAULT_QUIET: QuietHours = { start: '21:00', end: '08:00', tz: 'Africa/Douala' };

const mins = (hhmm: string) => {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!m) throw new RangeError(`bad time ${hhmm}`);
  return Number(m[1]) * 60 + Number(m[2]);
};

function localMinutes(at: Date, tz: string): number {
  const p = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  return (
    Number(p.find((x) => x.type === 'hour')!.value) * 60 + Number(p.find((x) => x.type === 'minute')!.value)
  );
}

export function isQuiet(at: Date, q: QuietHours = DEFAULT_QUIET): boolean {
  const s = mins(q.start);
  const e = mins(q.end);
  if (s === e) return false;
  const n = localMinutes(at, q.tz);
  return s < e ? n >= s && n < e : n >= s || n < e;
}

/** When a marketing message may go: now, or the end of the current quiet window (minute precision). */
export function nextAllowed(at: Date, q: QuietHours = DEFAULT_QUIET): Date {
  if (!isQuiet(at, q)) return at;
  const n = localMinutes(at, q.tz);
  const e = mins(q.end);
  const wait = (e - n + 1440) % 1440;
  const d = new Date(at.getTime() + wait * 60_000);
  d.setUTCSeconds(0, 0);
  return d;
}
