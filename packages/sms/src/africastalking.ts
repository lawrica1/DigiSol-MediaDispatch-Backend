/**
 * Africa's Talking SMS: POST /version1/messaging (form: username, to, message, from), header apiKey.
 * Hosts: api.africastalking.com (live), api.sandbox.africastalking.com (username "sandbox").
 * Per-recipient status codes: 100 Processed, 101 Sent, 102 Queued are accepted; 401–407 and 5xx are not.
 * Delivery reports and inbound messages are unsigned form posts, so their URLs carry a secret path token that the API
 * checks; the message ids they report are always matched to messages we sent.
 */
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

export const AT_HOSTS = {
  sandbox: 'https://api.sandbox.africastalking.com',
  live: 'https://api.africastalking.com',
} as const;

export interface AfricasTalkingConfig {
  env: keyof typeof AT_HOSTS;
  username: string;
  apiKey: string;
  /** registered sender id or short code; omitted = the provider's shared sender */
  from?: string | undefined;
  fetch?: FetchFn;
  baseUrl?: string;
}

interface AtRecipient {
  statusCode: number;
  number: string;
  status: string;
  cost?: string;
  messageId?: string;
}

/** Codes that mean this route did not take the message: another provider may. */
const NOT_ACCEPTED = new Set([401, 402, 404, 407, 500, 501, 502]);
const CODE: Record<number, string> = {
  401: 'risk_hold',
  402: 'invalid_sender',
  403: 'invalid_number',
  404: 'unsupported_number',
  405: 'insufficient_balance',
  406: 'blacklisted',
  407: 'could_not_route',
  500: 'provider_error',
  501: 'gateway_error',
  502: 'rejected_by_gateway',
};

export function atDeliveryStatus(s: string | undefined): SmsStatus {
  switch (s) {
    case 'Success':
      return 'delivered';
    case 'Sent':
    case 'Submitted':
    case 'Buffered':
      return 'sent';
    case 'Rejected':
      return 'undelivered';
    case 'Failed':
      return 'failed';
    default:
      return 'queued';
  }
}

export class AfricasTalkingSms implements SmsProvider {
  readonly id = 'africastalking' as const;
  readonly #f: FetchFn;
  readonly #base: string;
  constructor(private readonly c: AfricasTalkingConfig) {
    this.#f = c.fetch ?? fetch;
    this.#base = c.baseUrl ?? AT_HOSTS[c.env];
  }

  async send(m: SmsSend): Promise<SmsResult> {
    const r = await postForm<{ SMSMessageData?: { Message?: string; Recipients?: AtRecipient[] } }>(
      'africastalking',
      this.#f,
      `${this.#base}/version1/messaging`,
      { username: this.c.username, to: m.to, message: m.body, ...(this.c.from ? { from: this.c.from } : {}) },
      { apiKey: this.c.apiKey },
    );
    const rec = r.SMSMessageData?.Recipients?.[0];
    if (!rec) throw new SmsError('africastalking', 'not_accepted', 'no_recipient');
    if (rec.statusCode >= 100 && rec.statusCode <= 102)
      return {
        provider: 'africastalking',
        providerRef: rec.messageId ?? '',
        status: rec.statusCode === 101 ? 'sent' : 'queued',
        cost: rec.cost,
      };
    const code = CODE[rec.statusCode] ?? `status_${rec.statusCode}`;
    throw new SmsError(
      'africastalking',
      NOT_ACCEPTED.has(rec.statusCode) ? 'not_accepted' : 'rejected',
      code,
    );
  }

  parseStatus(form: Record<string, string>): DeliveryReport {
    if (!form.id) throw new SmsError('africastalking', 'rejected', 'bad_body');
    return {
      provider: 'africastalking',
      providerRef: form.id,
      status: atDeliveryStatus(form.status),
      errorCode: form.failureReason || undefined,
    };
  }

  parseInbound(form: Record<string, string>): InboundSms {
    return {
      provider: 'africastalking',
      from: form.from ?? '',
      to: form.to ?? '',
      text: form.text ?? '',
      providerRef: form.id ?? '',
    };
  }
}
