/** Webhook signature checks. Receivers verify before storing anything (SDD). */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

function eq(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Meta (Facebook, Instagram, WhatsApp, Threads): `X-Hub-Signature-256: sha256=<hex HMAC of raw body with app secret>`. */
export function verifyMetaSignature(rawBody: Buffer, header: string | undefined, appSecret: string): boolean {
  if (!header?.startsWith('sha256=') || !appSecret) return false;
  const expected = 'sha256=' + createHmac('sha256', appSecret).update(rawBody).digest('hex');
  return eq(header, expected);
}

/** Meta subscription handshake: echo `hub.challenge` when the verify token matches. */
export function metaHandshake(q: Record<string, unknown>, verifyToken: string): string | null {
  return q['hub.mode'] === 'subscribe' &&
    typeof q['hub.challenge'] === 'string' &&
    !!verifyToken &&
    eq(String(q['hub.verify_token'] ?? ''), verifyToken)
    ? q['hub.challenge']
    : null;
}

/** Telegram `setWebhook(secret_token)` → header `X-Telegram-Bot-Api-Secret-Token`. */
export function verifyTelegramSecret(header: string | undefined, secret: string): boolean {
  return !!header && !!secret && eq(header, secret);
}

/** TikTok: `TikTok-Signature: t=<unix>,s=<hex HMAC-SHA256 of "<t>.<body>" with client secret>`; 5-minute tolerance. */
export function verifyTikTokSignature(
  rawBody: Buffer,
  header: string | undefined,
  clientSecret: string,
  nowMs = Date.now(),
): boolean {
  if (!header || !clientSecret) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
  const t = Number(parts.t);
  if (!parts.s || !Number.isFinite(t) || Math.abs(nowMs / 1000 - t) > 300) return false;
  const expected = createHmac('sha256', clientSecret)
    .update(`${t}.${rawBody.toString('utf8')}`)
    .digest('hex');
  return eq(parts.s, expected);
}

export interface WebhookEvent {
  provider: 'meta' | 'telegram' | 'tiktok';
  eventId: string;
  /** Object the event is about: page/IG user id, chat id, open_id. */
  account?: string;
  kind: string;
}

/** Extracts a stable id per event so a redelivered webhook is stored once (unique provider + event id). */
export function metaEvents(payload: unknown, rawBody: Buffer): WebhookEvent[] {
  const p = payload as {
    object?: string;
    entry?: { id?: string; time?: number; changes?: { field?: string }[] }[];
  };
  const digest = createHash('sha256').update('md-webhook-id\n').update(rawBody).digest('hex').slice(0, 24);
  return (p.entry ?? []).flatMap((e, i) =>
    (e.changes?.length ? e.changes : [{ field: 'messaging' }]).map((c, j) => ({
      provider: 'meta' as const,
      eventId: `${p.object ?? 'unknown'}:${e.id ?? '?'}:${e.time ?? 0}:${digest}:${i}.${j}`,
      ...(e.id ? { account: e.id } : {}),
      kind: `${p.object ?? 'unknown'}.${c.field ?? 'unknown'}`,
    })),
  );
}
