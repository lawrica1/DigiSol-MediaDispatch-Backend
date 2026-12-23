/**
 * Fapshi (MTN MoMo and Orange Money, Cameroon): second rail and hosted-link fallback.
 * Headers apiuser + apikey. POST /initiate-pay (hosted link, 24 h), POST /direct-pay (push; off on live until Fapshi
 * enables it), GET /payment-status/{transId} (max 6/min per transaction), GET /transaction/{userId}, POST /expire-pay.
 * Fapshi has no idempotency keys and does not retry webhooks, so: before retrying a timed-out create we look the
 * payment up by our id; the webhook (static x-wh-secret) is only a hint and is confirmed with payment-status; the
 * reconciliation job covers missed webhooks.
 */
import { timingSafeEqual } from 'node:crypto';
import { ProviderError } from '../errors.js';
import { callJson, header } from '../http.js';
import type {
  CreateInput,
  CreateResult,
  FetchFn,
  PaymentAdapter,
  Status,
  StatusResult,
  WebhookEvent,
  WebhookInput,
} from '../types.js';

export const FAPSHI_HOSTS = {
  sandbox: 'https://sandbox.fapshi.com',
  live: 'https://live.fapshi.com',
} as const;
/** Stay under Fapshi's 6 status requests per minute per transaction. */
export const FAPSHI_STATUS_PER_MIN = 5;

export interface FapshiConfig {
  env: keyof typeof FAPSHI_HOSTS;
  apiUser: string;
  apiKey: string;
  webhookSecret: string;
  /** direct-pay is disabled on live accounts until Fapshi enables it; without it the hosted link is used */
  directPay: boolean;
  fetch?: FetchFn;
  baseUrl?: string;
  now?: () => number;
}

export function fapshiStatus(s: string | undefined): Status {
  switch ((s ?? '').toUpperCase()) {
    case 'SUCCESSFUL':
      return 'succeeded';
    case 'FAILED':
      return 'failed';
    case 'EXPIRED':
      return 'expired';
    default:
      return 'pending';
  }
}

interface FapshiTx {
  transId: string;
  status: string;
  amount?: number;
  externalId?: string;
  userId?: string;
  financialTransId?: string;
  dateInitiated?: string;
}

export class FapshiAdapter implements PaymentAdapter {
  readonly provider = 'fapshi' as const;
  readonly methods = ['mtn_momo', 'orange_money'] as const;
  readonly #fetch: FetchFn;
  readonly #base: string;
  readonly #polls = new Map<string, number[]>();

  constructor(private readonly c: FapshiConfig) {
    this.#fetch = c.fetch ?? fetch;
    this.#base = c.baseUrl ?? FAPSHI_HOSTS[c.env];
  }

  #now() {
    return this.c.now?.() ?? Date.now();
  }

  #h() {
    return { apiuser: this.c.apiUser, apikey: this.c.apiKey };
  }

  /** Our own guard for the per-transaction status limit (the provider blocks above 6/min). */
  #takePoll(transId: string) {
    const now = this.#now();
    const recent = (this.#polls.get(transId) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= FAPSHI_STATUS_PER_MIN)
      throw new ProviderError('fapshi', 'throttled', 'status_rate_limit');
    recent.push(now);
    this.#polls.set(transId, recent);
    if (this.#polls.size > 5000) this.#polls.delete(this.#polls.keys().next().value!);
  }

  async create(i: CreateInput): Promise<CreateResult> {
    if (i.currency !== 'XAF' || !Number.isInteger(i.amountMinor) || i.amountMinor < 100)
      throw new ProviderError('fapshi', 'rejected', 'invalid_amount');
    const common = {
      amount: i.amountMinor,
      userId: i.paymentId,
      externalId: i.paymentId,
      message: i.description.slice(0, 100),
      ...(i.email ? { email: i.email } : {}),
    };
    if (this.c.directPay && i.phone) {
      const r = await callJson<{ transId: string }>('fapshi', this.#fetch, `${this.#base}/direct-pay`, {
        method: 'POST',
        mutating: true,
        headers: this.#h(),
        body: {
          ...common,
          phone: i.phone.replace(/^\+237/, ''),
          medium: i.method === 'orange_money' ? 'orange money' : 'mobile money',
        },
      });
      if (!r?.transId) throw new ProviderError('fapshi', 'ambiguous', 'no_reference');
      return { externalRef: r.transId, status: 'pending' };
    }
    const r = await callJson<{ link: string; transId: string }>(
      'fapshi',
      this.#fetch,
      `${this.#base}/initiate-pay`,
      {
        method: 'POST',
        mutating: true,
        headers: this.#h(),
        body: { ...common, redirectUrl: i.returnUrl },
      },
    );
    if (!r?.transId || !r.link) throw new ProviderError('fapshi', 'ambiguous', 'no_reference');
    return {
      externalRef: r.transId,
      status: 'pending',
      checkoutUrl: r.link,
      expiresAt: new Date(this.#now() + 24 * 3600_000),
    };
  }

  async status(transId: string): Promise<StatusResult> {
    this.#takePoll(transId);
    const t = await callJson<FapshiTx>(
      'fapshi',
      this.#fetch,
      `${this.#base}/payment-status/${encodeURIComponent(transId)}`,
      { headers: this.#h() },
    );
    return {
      externalRef: t.transId ?? transId,
      status: fapshiStatus(t.status),
      amountMinor: t.amount,
      currency: 'XAF',
      operatorRef: t.financialTransId,
      paymentId: t.externalId,
    };
  }

  /** GET /transaction/{userId}: we send our payment id as userId, so this finds a create whose answer was lost. */
  async findByPaymentId(paymentId: string): Promise<StatusResult | null> {
    const list = await callJson<FapshiTx[]>(
      'fapshi',
      this.#fetch,
      `${this.#base}/transaction/${encodeURIComponent(paymentId)}`,
      { headers: this.#h() },
    );
    const mine = (Array.isArray(list) ? list : []).filter((t) => t.externalId === paymentId);
    if (!mine.length) return null;
    // More than one means a duplicate charge attempt; the newest wins and the caller flags the rest.
    mine.sort((a, b) => String(b.dateInitiated ?? '').localeCompare(String(a.dateInitiated ?? '')));
    const t = mine[0]!;
    return {
      externalRef: t.transId,
      status: fapshiStatus(t.status),
      amountMinor: t.amount,
      currency: 'XAF',
      paymentId,
    };
  }

  async expire(transId: string): Promise<void> {
    await callJson('fapshi', this.#fetch, `${this.#base}/expire-pay`, {
      method: 'POST',
      mutating: true,
      headers: this.#h(),
      body: { transId },
    });
  }

  async parseWebhook(i: WebhookInput): Promise<WebhookEvent> {
    const got = header(i.headers, 'x-wh-secret') ?? '';
    const a = Buffer.from(got);
    const b = Buffer.from(this.c.webhookSecret);
    if (!this.c.webhookSecret || a.length !== b.length || !timingSafeEqual(a, b))
      throw new ProviderError('fapshi', 'invalid_signature', 'bad_secret');
    let body: FapshiTx;
    try {
      body = JSON.parse(i.rawBody) as FapshiTx;
    } catch {
      throw new ProviderError('fapshi', 'rejected', 'bad_body');
    }
    if (!body.transId) throw new ProviderError('fapshi', 'rejected', 'bad_body');
    const status = fapshiStatus(body.status);
    return {
      eventId: `${body.transId}:${(body.status ?? '').toUpperCase()}`,
      provider: 'fapshi',
      externalRef: body.transId,
      paymentId: body.externalId,
      status,
      authoritative: false,
      type: `payment.${status}`,
    };
  }
}
