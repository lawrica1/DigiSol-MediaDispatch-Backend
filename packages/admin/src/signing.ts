/**
 * Standard Webhooks v1 signatures (https://www.standardwebhooks.com): headers webhook-id, webhook-timestamp and
 * webhook-signature = "v1,<base64 HMAC-SHA256 of id.timestamp.body>" with the base64 part of a whsec_ secret.
 * Receivers can verify with any Standard Webhooks library; verifyWebhook below is the reference used in tests
 * and in the developer documentation.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const SECRET_PREFIX = 'whsec_';
/** Receivers should refuse messages older or newer than this (replay protection). */
export const TOLERANCE_SEC = 5 * 60;

export function newWebhookSecret(rand: (n: number) => Buffer = randomBytes): string {
  return SECRET_PREFIX + rand(32).toString('base64');
}

function keyOf(secret: string): Buffer {
  if (!secret.startsWith(SECRET_PREFIX)) throw new Error('not a webhook secret');
  const key = Buffer.from(secret.slice(SECRET_PREFIX.length), 'base64');
  if (key.length < 24 || key.length > 64) throw new Error('webhook secret must be 24 to 64 bytes');
  return key;
}

export function signWebhook(secret: string, id: string, timestampSec: number, body: string): string {
  const mac = createHmac('sha256', keyOf(secret))
    .update(`${id}.${timestampSec}.${body}`, 'utf8')
    .digest('base64');
  return `v1,${mac}`;
}

export function webhookHeaders(
  secret: string,
  id: string,
  timestampSec: number,
  body: string,
): Record<string, string> {
  return {
    'content-type': 'application/json',
    'webhook-id': id,
    'webhook-timestamp': String(timestampSec),
    'webhook-signature': signWebhook(secret, id, timestampSec, body),
  };
}

/** Verifies headers as a receiver would. Several space-separated signatures are allowed (secret rotation). */
export function verifyWebhook(
  secret: string,
  headers: Record<string, string | undefined>,
  body: string,
  nowSec: number,
): boolean {
  const id = headers['webhook-id'];
  const ts = Number(headers['webhook-timestamp']);
  const sigs = headers['webhook-signature'];
  if (!id || !Number.isInteger(ts) || !sigs) return false;
  if (Math.abs(nowSec - ts) > TOLERANCE_SEC) return false;
  const expected = Buffer.from(signWebhook(secret, id, ts, body).slice(3), 'base64');
  return sigs.split(' ').some((s) => {
    const [v, mac] = s.split(',');
    if (v !== 'v1' || !mac) return false;
    const got = Buffer.from(mac, 'base64');
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

/**
 * Delay before each attempt after the first (Standard Webhooks schedule): 5 s, 5 min, 30 min, 2 h, 5 h, 10 h,
 * 14 h, 20 h, 24 h. A message that fails all ten attempts gives up and the endpoint is switched off.
 */
export const RETRY_DELAYS_MS: readonly number[] = [5, 300, 1800, 7200, 18000, 36000, 50400, 72000, 86400].map(
  (s) => s * 1000,
);
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

/** Delay before the next attempt, or null when the message should give up. `attempts` = attempts made so far. */
export function nextDelay(attempts: number): number | null {
  return attempts >= 1 && attempts < MAX_ATTEMPTS ? RETRY_DELAYS_MS[attempts - 1]! : null;
}

/** Events a webhook endpoint can subscribe to. */
export const WEBHOOK_EVENTS = [
  'post.published',
  'post.failed',
  'approval.requested',
  'approval.decided',
  'inbox.message_received',
  'report.ready',
  'payment.settled',
  'invoice.issued',
  'member.joined',
  'data_request.completed',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number] | 'webhook.test';
