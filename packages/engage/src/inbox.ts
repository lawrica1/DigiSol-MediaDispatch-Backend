/**
 * Unified Inbox rules: messaging windows (research F3, F4), SLAs and reply budgets (F6, F7).
 */

export type InboxPlatform =
  'whatsapp' | 'instagram' | 'facebook' | 'linkedin' | 'x' | 'youtube' | 'tiktok' | 'telegram' | 'gbp';
export type InboxKind = 'comment' | 'direct_message' | 'whatsapp' | 'mention' | 'review';

const HOUR = 3_600_000;

export interface WindowState {
  /** Free-form replies are allowed now. */
  open: boolean;
  /** When the free-form window closes (null when the platform has no window or no inbound message yet). */
  closesAt: Date | null;
  /** Milliseconds left in the window (0 when closed). */
  remainingMs: number;
  /** What a reply must be when the window is closed. */
  whenClosed: 'template' | 'human_agent' | 'none' | 'not_allowed';
}

/**
 * WhatsApp: free-form replies within 24 hours of the customer's last message, approved templates after.
 * Instagram and Messenger DMs: 24 hours, then the human-agent tag allows replies up to 7 days.
 * Comments, mentions and reviews have no window.
 */
export function messagingWindow(
  platform: InboxPlatform,
  kind: InboxKind,
  lastInboundAt: Date | null,
  now = new Date(),
): WindowState {
  const dm = kind === 'whatsapp' || kind === 'direct_message';
  if (!dm || !['whatsapp', 'instagram', 'facebook'].includes(platform))
    return { open: true, closesAt: null, remainingMs: 0, whenClosed: 'none' };
  if (!lastInboundAt)
    return {
      open: false,
      closesAt: null,
      remainingMs: 0,
      whenClosed: platform === 'whatsapp' ? 'template' : 'not_allowed',
    };
  const closesAt = new Date(lastInboundAt.getTime() + 24 * HOUR);
  const remainingMs = Math.max(0, closesAt.getTime() - now.getTime());
  if (remainingMs > 0)
    return {
      open: true,
      closesAt,
      remainingMs,
      whenClosed: platform === 'whatsapp' ? 'template' : 'human_agent',
    };
  if (platform === 'whatsapp') return { open: false, closesAt, remainingMs: 0, whenClosed: 'template' };
  const agentUntil = lastInboundAt.getTime() + 7 * 24 * HOUR;
  return {
    open: false,
    closesAt,
    remainingMs: 0,
    whenClosed: now.getTime() < agentUntil ? 'human_agent' : 'not_allowed',
  };
}

/** From 1 Oct 2026 the first 1,000 WhatsApp service replies per month per business number are free (F3). */
export const WHATSAPP_FREE_SERVICE_PER_MONTH = 1000;

export function whatsappReplyCost(
  sentThisMonth: number,
  ratePerMessageMinor: number,
): { free: boolean; costMinor: number } {
  const free = sentThisMonth < WHATSAPP_FREE_SERVICE_PER_MONTH;
  return { free, costMinor: free ? 0 : Math.max(0, Math.round(ratePerMessageMinor)) };
}

export type Priority = 'low' | 'normal' | 'high' | 'urgent';
export const SLA_HOURS: Record<Priority, number> = { urgent: 1, high: 4, normal: 24, low: 72 };

export function slaDue(receivedAt: Date, priority: Priority): Date {
  return new Date(receivedAt.getTime() + SLA_HOURS[priority] * HOUR);
}

export function slaState(due: Date | null, now = new Date()): 'none' | 'ok' | 'due_soon' | 'breached' {
  if (!due) return 'none';
  const left = due.getTime() - now.getTime();
  if (left < 0) return 'breached';
  return left < HOUR ? 'due_soon' : 'ok';
}

/** Guesses priority from the message: payment and complaint words raise it (EN, FR, Pidgin). */
export function guessPriority(text: string): Priority {
  const t = text.toLowerCase();
  if (/(scam|fraud|arnaque|police|lawyer|avocat|urgent|urgence)/.test(t)) return 'urgent';
  if (
    /(refund|rembours|not working|ne marche|no di work|complain|plainte|payment|paiement|money|moni|momo)/.test(
      t,
    )
  )
    return 'high';
  return 'normal';
}

/** YouTube: a reply costs 50 quota units of the project's 10,000 per day (F7). */
export const YOUTUBE_REPLY_UNITS = 50;
export const YOUTUBE_DAILY_UNITS = 10_000;

export function youtubeRepliesLeft(unitsUsedToday: number): number {
  return Math.max(0, Math.floor((YOUTUBE_DAILY_UNITS - unitsUsedToday) / YOUTUBE_REPLY_UNITS));
}

/** X: each post read for the inbox costs USD 0.005 (F6); returns the cost in US cents for `reads` posts. */
export const X_READ_USD = 0.005;
export function xReadCostCents(reads: number): number {
  return Math.round(Math.max(0, reads) * X_READ_USD * 100 * 100) / 100;
}

/** Platforms whose comments or messages are synced into the inbox (TikTok is linked out, F8). */
export function inboxSupport(platform: InboxPlatform): { sync: boolean; reply: boolean; note?: string } {
  if (platform === 'tiktok') return { sync: false, reply: false, note: 'tiktok_no_api' };
  if (platform === 'x') return { sync: true, reply: true, note: 'x_paid_reads' };
  if (platform === 'gbp') return { sync: true, reply: true };
  return { sync: true, reply: true };
}
