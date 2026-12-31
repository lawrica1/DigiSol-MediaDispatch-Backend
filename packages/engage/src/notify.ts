/**
 * Notification routing rules: which events exist, which channels each person gets them on, and quiet hours.
 * In-app notices are always kept; email follows the person's preference, waits for the digest when they chose
 * one, and is held during quiet hours unless the event is critical.
 */
import { DEFAULT_TZ, isTimeZone, localParts } from './time.js';

export type Severity = 'info' | 'warning' | 'critical';
export type Channel = 'in_app' | 'email';

/** Every event a person can tune. `critical` events ignore quiet hours and cannot turn email off. */
export const NOTIFY_EVENTS = {
  'post.failed': { group: 'publishing', email: true, critical: true },
  'post.published': { group: 'publishing', email: false, critical: false },
  'approval.requested': { group: 'approvals', email: true, critical: false },
  'approval.decided': { group: 'approvals', email: true, critical: false },
  'approval.overdue': { group: 'approvals', email: true, critical: false },
  'boost.pending': { group: 'ads', email: true, critical: false },
  'boost.approved': { group: 'ads', email: true, critical: false },
  'boost.rejected': { group: 'ads', email: true, critical: false },
  'boost.failed': { group: 'ads', email: true, critical: true },
  'boost.completed': { group: 'ads', email: true, critical: false },
  'inbox.assigned': { group: 'inbox', email: false, critical: false },
  'inbox.reply_failed': { group: 'inbox', email: false, critical: false },
  'inbox.sla_breach': { group: 'inbox', email: true, critical: false },
  'channel.expiring': { group: 'channels', email: true, critical: false },
  'channel.disconnected': { group: 'channels', email: true, critical: true },
  'report.ready': { group: 'reports', email: false, critical: false },
  'mention.received': { group: 'inbox', email: false, critical: false },
} as const satisfies Record<string, { group: string; email: boolean; critical: boolean }>;

export type NotifyEvent = keyof typeof NOTIFY_EVENTS;

export function isNotifyEvent(e: string): e is NotifyEvent {
  return Object.hasOwn(NOTIFY_EVENTS, e);
}

export interface Pref {
  channels: readonly string[];
  digest: boolean;
}

export interface QuietHours {
  /** "HH:MM" local start (inclusive) */
  start: string;
  /** "HH:MM" local end (exclusive); may be earlier than start (overnight) */
  end: string;
  tz?: string | undefined;
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function validQuietHours(q: unknown): q is QuietHours {
  if (!q || typeof q !== 'object') return false;
  const o = q as Record<string, unknown>;
  if (typeof o.start !== 'string' || typeof o.end !== 'string') return false;
  if (!HHMM.test(o.start) || !HHMM.test(o.end) || o.start === o.end) return false;
  return o.tz === undefined || (typeof o.tz === 'string' && isTimeZone(o.tz));
}

const mins = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

/** True when `at` falls inside the person's quiet hours (overnight windows supported). */
export function inQuietHours(q: QuietHours | null | undefined, at: Date): boolean {
  if (!q || !validQuietHours(q)) return false;
  const p = localParts(at, q.tz ?? DEFAULT_TZ);
  const now = p.hour * 60 + p.minute;
  const s = mins(q.start);
  const e = mins(q.end);
  return s < e ? now >= s && now < e : now >= s || now < e;
}

/** Default channels for an event when the person has not chosen. */
export function defaultChannels(event: string): Channel[] {
  return isNotifyEvent(event) && NOTIFY_EVENTS[event].email ? ['in_app', 'email'] : ['in_app'];
}

export interface Route {
  inApp: true;
  /** send email now */
  email: boolean;
  /** hold the email for the daily digest */
  digest: boolean;
  /** why email was held back, for the delivery log */
  held?: 'quiet_hours' | 'digest' | 'off';
}

/** Decides how one notice reaches one person. */
export function route(
  event: string,
  severity: Severity,
  pref: Pref | null,
  quiet: QuietHours | null,
  at: Date,
): Route {
  const critical = severity === 'critical' || (isNotifyEvent(event) && NOTIFY_EVENTS[event].critical);
  const channels = pref?.channels ?? defaultChannels(event);
  const wantsEmail = critical || channels.includes('email');
  if (!wantsEmail) return { inApp: true, email: false, digest: false, held: 'off' };
  if (critical) return { inApp: true, email: true, digest: false };
  if (pref?.digest) return { inApp: true, email: false, digest: true, held: 'digest' };
  if (inQuietHours(quiet, at)) return { inApp: true, email: false, digest: true, held: 'quiet_hours' };
  return { inApp: true, email: true, digest: false };
}
