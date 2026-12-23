/**
 * Platform webhooks. Mounted before the JSON parser: signatures are computed over the raw bytes.
 * Each verified event is stored once (unique provider + event id) and handed to the worker; the response is fast
 * and never depends on processing. Unsigned or badly signed requests are refused and not stored.
 */
import express, { Router, type Request, type Response } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  metaEvents,
  metaHandshake,
  verifyMetaSignature,
  verifyTelegramSecret,
  verifyTikTokSignature,
  type WebhookEvent,
} from '@md/connectors';
import { ProviderError, type Provider, type WebhookEvent as PaymentEvent } from '@md/payments';
import { SmsError, type AfricasTalkingSms, type TwilioSms } from '@md/sms';
import type { AppContext } from '../context.js';

/** What intake stores: platform events (connectors) and, since 3.5, payment and SMS provider events. */
type Intake = Pick<WebhookEvent, 'eventId'> & { provider: string; kind?: string; account?: string };

const raw = express.raw({ type: () => true, limit: '1mb' });
const KEEP_HEADERS = ['content-type', 'user-agent', 'x-request-id'];

function parse(buf: Buffer): unknown {
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
}

/** Registered md_system use: webhooks_in rows have no tenant yet (the worker resolves the channel). */
async function store(ctx: AppContext, req: Request, ev: Intake, payload: unknown): Promise<string | null> {
  const headers = Object.fromEntries(KEEP_HEADERS.map((h) => [h, req.get(h) ?? null]));
  const rows = await ctx.sysDb.$queryRaw<{ id: string }[]>`
    INSERT INTO webhooks_in (provider, event_id, signature_valid, headers, payload)
    VALUES (${ev.provider}, ${ev.eventId}, true, ${JSON.stringify(headers)}::jsonb, ${JSON.stringify(payload)}::jsonb)
    ON CONFLICT (provider, event_id) DO NOTHING
    RETURNING id`;
  return rows[0]?.id ?? null;
}

async function intake(ctx: AppContext, req: Request, res: Response, events: Intake[], payload: unknown) {
  for (const ev of events) {
    const id = await store(ctx, req, ev, payload);
    if (id) await ctx.queues.webhooks.add('webhook', { webhookId: id }, { jobId: `wh-${id}` });
  }
  res.status(200).json({ received: events.length });
}

export function webhooksRouter(ctx: AppContext): Router {
  const r = Router();
  const c = ctx.config;

  // Meta (Facebook, Instagram, Threads, WhatsApp): GET verification handshake, POST signed with the app secret.
  r.get('/api/webhooks/meta', (req, res) => {
    const challenge = c.META_WEBHOOK_VERIFY_TOKEN
      ? metaHandshake(req.query as Record<string, unknown>, c.META_WEBHOOK_VERIFY_TOKEN)
      : null;
    // Echo only a plain token (Meta sends digits): never reflect arbitrary text.
    if (challenge === null || !/^[A-Za-z0-9_-]{1,128}$/.test(challenge)) return res.status(403).end();
    res.type('text/plain').send(challenge);
  });
  r.post('/api/webhooks/meta', raw, async (req, res) => {
    const body = req.body as Buffer;
    if (
      !c.META_APP_SECRET ||
      !Buffer.isBuffer(body) ||
      !verifyMetaSignature(body, req.get('x-hub-signature-256'), c.META_APP_SECRET)
    ) {
      ctx.log.warn({ provider: 'meta' }, 'webhook signature rejected');
      return res.status(401).end();
    }
    const payload = parse(body);
    if (payload === null) return res.status(400).end();
    await intake(ctx, req, res, metaEvents(payload, body), payload);
  });

  // Telegram: the secret token set with setWebhook comes back in a header.
  r.post('/api/webhooks/telegram', raw, async (req, res) => {
    const body = req.body as Buffer;
    if (
      !c.TELEGRAM_WEBHOOK_SECRET ||
      !verifyTelegramSecret(req.get('x-telegram-bot-api-secret-token'), c.TELEGRAM_WEBHOOK_SECRET)
    ) {
      return res.status(401).end();
    }
    const payload = parse(body) as {
      update_id?: number;
      channel_post?: { chat?: { id?: number } };
      my_chat_member?: { chat?: { id?: number } };
    } | null;
    if (!payload || typeof payload.update_id !== 'number') return res.status(400).end();
    const chat = payload.my_chat_member?.chat?.id ?? payload.channel_post?.chat?.id;
    await intake(
      ctx,
      req,
      res,
      [
        {
          provider: 'telegram',
          eventId: String(payload.update_id),
          ...(chat ? { account: String(chat) } : {}),
          kind: payload.my_chat_member ? 'my_chat_member' : 'update',
        },
      ],
      payload,
    );
  });

  // TikTok: HMAC over "timestamp.body" with the client secret, with a 5-minute window.
  r.post('/api/webhooks/tiktok', raw, async (req, res) => {
    const body = req.body as Buffer;
    if (
      !c.TIKTOK_CLIENT_SECRET ||
      !Buffer.isBuffer(body) ||
      !verifyTikTokSignature(body, req.get('tiktok-signature'), c.TIKTOK_CLIENT_SECRET, ctx.now().getTime())
    ) {
      return res.status(401).end();
    }
    const payload = parse(body) as { event?: string; user_openid?: string; create_time?: number } | null;
    if (!payload) return res.status(400).end();
    const eventId = createHash('sha256').update(body).digest('hex').slice(0, 32);
    await intake(
      ctx,
      req,
      res,
      [
        {
          provider: 'tiktok',
          eventId,
          ...(payload.user_openid ? { account: payload.user_openid } : {}),
          kind: payload.event ?? 'unknown',
        },
      ],
      payload,
    );
  });

  // ── Payments (3.5): Campay (GET or POST, JWT signature in the query), Fapshi (static secret header), Stripe
  // (signed body). Only verified events are stored; Campay and Fapshi events are then confirmed with the provider.
  const payment = (provider: Provider) => async (req: Request, res: Response) => {
    const adapter = ctx.growth.adapters[provider];
    if (!adapter) return res.status(404).end();
    const body = Buffer.isBuffer(req.body) ? (req.body as Buffer) : Buffer.alloc(0);
    let ev: PaymentEvent;
    try {
      ev = await adapter.parseWebhook({
        headers: req.headers,
        query: Object.fromEntries(
          Object.entries(req.query).map(([k, v]) => [k, typeof v === 'string' ? v : undefined]),
        ),
        rawBody: body.toString('utf8'),
      });
    } catch (e) {
      if (e instanceof ProviderError) {
        ctx.log.warn({ provider, kind: e.kind }, 'payment webhook rejected');
        return res.status(e.kind === 'invalid_signature' ? 401 : 400).end();
      }
      throw e;
    }
    await intake(ctx, req, res, [{ provider, eventId: ev.eventId, kind: ev.type }], { event: ev });
  };
  r.get('/api/webhooks/payments/campay', payment('campay'));
  r.post('/api/webhooks/payments/campay', raw, payment('campay'));
  r.post('/api/webhooks/payments/fapshi', raw, payment('fapshi'));
  r.post('/api/webhooks/payments/stripe', raw, payment('stripe'));

  // ── SMS (3.5): delivery reports and replies. Twilio signs with the auth token over the public URL; Africa's
  // Talking does not sign, so its callback URL carries a long secret path segment (SMS_WEBHOOK_TOKEN).
  const form = (req: Request) =>
    Object.fromEntries(
      new URLSearchParams(Buffer.isBuffer(req.body) ? (req.body as Buffer).toString('utf8') : ''),
    );
  const twilio = ctx.growth.smsProviders.find((p) => p.id === 'twilio') as TwilioSms | undefined;
  const at = ctx.growth.smsProviders.find((p) => p.id === 'africastalking') as AfricasTalkingSms | undefined;
  const smsIntake = async (
    req: Request,
    res: Response,
    kind: 'status' | 'inbound',
    parse: () => { providerRef: string; status?: string },
  ) => {
    let item;
    try {
      item = parse();
    } catch (e) {
      if (e instanceof SmsError) return res.status(e.kind === 'invalid_signature' ? 401 : 400).end();
      throw e;
    }
    const provider = req.path.includes('/twilio/') ? 'twilio' : 'africastalking';
    const body = Buffer.isBuffer(req.body) ? (req.body as Buffer) : Buffer.alloc(0);
    const ref = item.providerRef || createHash('sha256').update(body).digest('hex').slice(0, 32);
    await intake(
      ctx,
      req,
      res,
      [{ provider: `sms_${provider}`, eventId: `${kind}:${ref}:${item.status ?? ''}`, kind }],
      { kind, item },
    );
    if (!res.headersSent) res.status(200).end();
  };
  const publicUrl = (req: Request) => `${c.PUBLIC_WEB_URL}${req.originalUrl}`;
  r.post('/api/webhooks/sms/twilio/status', raw, (req, res) => {
    if (!twilio) return res.status(404).end();
    return smsIntake(req, res, 'status', () =>
      twilio.parseStatus(publicUrl(req), form(req), req.get('x-twilio-signature')),
    );
  });
  r.post('/api/webhooks/sms/twilio/inbound', raw, (req, res) => {
    if (!twilio) return res.status(404).end();
    return smsIntake(req, res, 'inbound', () =>
      twilio.parseInbound(publicUrl(req), form(req), req.get('x-twilio-signature')),
    );
  });
  const atToken = (req: Request) => {
    const t = c.SMS_WEBHOOK_TOKEN;
    const got = String(req.params.token ?? '');
    return !!t && got.length === t.length && timingSafeEqual(Buffer.from(got), Buffer.from(t));
  };
  r.post('/api/webhooks/sms/africastalking/:token/status', raw, (req, res) => {
    if (!at || !atToken(req)) return res.status(404).end();
    return smsIntake(req, res, 'status', () => at.parseStatus(form(req)));
  });
  r.post('/api/webhooks/sms/africastalking/:token/inbound', raw, (req, res) => {
    if (!at || !atToken(req)) return res.status(404).end();
    return smsIntake(req, res, 'inbound', () => at.parseInbound(form(req)));
  });

  return r;
}
