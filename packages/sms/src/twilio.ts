/**
 * Twilio Programmable Messaging: POST /2010-04-01/Accounts/{AccountSid}/Messages.json (form), Basic auth with an API
 * key (SK…:secret) or the account SID and auth token. Status callbacks and inbound messages are signed with
 * X-Twilio-Signature: base64 HMAC-SHA1 over the full URL followed by the sorted POST parameters (key + value).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { postForm } from './http.js';
import {
  SmsError,
  type DeliveryReport,
  type FetchFn,
  type InboundSms,
  type SmsProvider,
  type SmsResult,
  type SmsSend,
  type SmsStatus,
} from './types.js';

export interface TwilioConfig {
  accountSid: string;
  /** API key SID (SK…) or the account SID */
  keySid: string;
  keySecret: string;
  /** auth token: needed to check webhook signatures */
  authToken: string;
  /** a Messaging Service (MG…) or a sender (number or alphanumeric id) */
  messagingServiceSid?: string | undefined;
  from?: string | undefined;
  fetch?: FetchFn;
  baseUrl?: string;
}

export function twilioStatus(s: string | undefined): SmsStatus {
  switch (s) {
    case 'delivered':
    case 'read':
      return 'delivered';
    case 'sent':
      return 'sent';
    case 'undelivered':
      return 'undelivered';
    case 'failed':
    case 'canceled':
      return 'failed';
    default:
      return 'queued';
  }
}

/** Twilio's signature: HMAC-SHA1(authToken, url + concat(sorted(key + value))). */
export function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  const data =
    url +
    Object.keys(params)
      .sort()
      .map((k) => k + params[k])
      .join('');
  return createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
}

export function verifyTwilio(
  authToken: string,
  url: string,
  params: Record<string, string>,
  signature: string | undefined,
): boolean {
  if (!signature || !authToken) return false;
  const want = Buffer.from(twilioSignature(authToken, url, params));
  const got = Buffer.from(signature);
  return want.length === got.length && timingSafeEqual(want, got);
}

export class TwilioSms implements SmsProvider {
  readonly id = 'twilio' as const;
  readonly #f: FetchFn;
  readonly #base: string;
  constructor(private readonly c: TwilioConfig) {
    this.#f = c.fetch ?? fetch;
    this.#base = c.baseUrl ?? 'https://api.twilio.com';
    if (!c.messagingServiceSid && !c.from)
      throw new Error('Twilio needs a Messaging Service SID or a sender');
  }

  async send(m: SmsSend): Promise<SmsResult> {
    const form: Record<string, string> = {
      To: m.to,
      Body: m.body,
      ...(this.c.messagingServiceSid
        ? { MessagingServiceSid: this.c.messagingServiceSid }
        : { From: this.c.from! }),
      ...(m.statusCallback ? { StatusCallback: m.statusCallback } : {}),
    };
    const auth = Buffer.from(`${this.c.keySid}:${this.c.keySecret}`).toString('base64');
    const r = await postForm<{
      sid?: string;
      status?: string;
      price?: string | null;
      price_unit?: string;
      error_code?: number | null;
    }>(
      'twilio',
      this.#f,
      `${this.#base}/2010-04-01/Accounts/${encodeURIComponent(this.c.accountSid)}/Messages.json`,
      form,
      { authorization: `Basic ${auth}` },
    );
    if (!r.sid) throw new SmsError('twilio', 'ambiguous', 'no_sid');
    return {
      provider: 'twilio',
      providerRef: r.sid,
      status: twilioStatus(r.status),
      cost: r.price ? `${r.price_unit ?? ''} ${r.price}`.trim() : undefined,
    };
  }

  /** Status callback (form fields MessageSid, MessageStatus, ErrorCode). `url` is the exact public URL Twilio called. */
  parseStatus(url: string, form: Record<string, string>, signature: string | undefined): DeliveryReport {
    if (!verifyTwilio(this.c.authToken, url, form, signature))
      throw new SmsError('twilio', 'invalid_signature', 'bad_signature');
    if (!form.MessageSid) throw new SmsError('twilio', 'rejected', 'bad_body');
    return {
      provider: 'twilio',
      providerRef: form.MessageSid,
      status: twilioStatus(form.MessageStatus),
      errorCode: form.ErrorCode || undefined,
    };
  }

  parseInbound(url: string, form: Record<string, string>, signature: string | undefined): InboundSms {
    if (!verifyTwilio(this.c.authToken, url, form, signature))
      throw new SmsError('twilio', 'invalid_signature', 'bad_signature');
    return {
      provider: 'twilio',
      from: form.From ?? '',
      to: form.To ?? '',
      text: form.Body ?? '',
      providerRef: form.MessageSid ?? '',
    };
  }
}
