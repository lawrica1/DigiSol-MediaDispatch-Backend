/**
 * Campay (MTN MoMo and Orange Money, Cameroon): the default mobile money rail.
 * Auth POST /api/token/ → "Authorization: Token …"; push POST /api/collect/; status GET /api/transaction/{ref}/;
 * refunds POST /api/withdraw/. Callbacks carry a JWT `signature` signed with the app's webhook key; every callback
 * is still confirmed with a status call before anything is credited.
 */
import { jwtVerify } from 'jose';
import { ProviderError } from '../errors.js';
import { callJson } from '../http.js';
import type {
  CreateInput,
  CreateResult,
  FetchFn,
  PaymentAdapter,
  RefundResult,
  Status,
  StatusResult,
  WebhookEvent,
  WebhookInput,
} from '../types.js';

export const CAMPAY_HOSTS = { demo: 'https://demo.campay.net', live: 'https://www.campay.net' } as const;
/** The demo environment accepts at most 100 XAF per transaction. */
export const CAMPAY_DEMO_MAX = 100;

export interface CampayConfig {
  env: keyof typeof CAMPAY_HOSTS;
  username: string;
  password: string;
  webhookKey: string;
  fetch?: FetchFn;
  baseUrl?: string;
  now?: () => number;
}

const ERRORS: Record<string, string> = {
  ER101: 'invalid_phone',
  ER102: 'unsupported_operator',
  ER201: 'invalid_amount',
  ER301: 'insufficient_balance',
};

export function campayStatus(s: string | undefined): Status {
  switch ((s ?? '').toUpperCase()) {
    case 'SUCCESSFUL':
      return 'succeeded';
    case 'FAILED':
      return 'failed';
    default:
      return 'pending';
  }
}

interface CampayTx {
  reference: string;
  status: string;
  amount?: number | string;
  currency?: string;
  operator?: string;
  code?: string;
  operator_reference?: string;
  external_reference?: string;
}

export class CampayAdapter implements PaymentAdapter {
  readonly provider = 'campay' as const;
  readonly methods = ['mtn_momo', 'orange_money'] as const;
  readonly #fetch: FetchFn;
  readonly #base: string;
  #token: { value: string; until: number } | null = null;

  constructor(private readonly c: CampayConfig) {
    this.#fetch = c.fetch ?? fetch;
    this.#base = c.baseUrl ?? CAMPAY_HOSTS[c.env];
  }

  #now() {
    return this.c.now?.() ?? Date.now();
  }

  async #auth(): Promise<string> {
    if (this.#token && this.#token.until > this.#now()) return this.#token.value;
    const r = await callJson<{ token: string; expires_in?: number }>(
      'campay',
      this.#fetch,
      `${this.#base}/api/token/`,
      {
        method: 'POST',
        body: { username: this.c.username, password: this.c.password },
      },
    );
    if (!r?.token) throw new ProviderError('campay', 'auth', 'no_token');
    // Campay tokens last about an hour; refresh a minute early.
    this.#token = { value: r.token, until: this.#now() + Math.max(60, (r.expires_in ?? 3600) - 60) * 1000 };
    return r.token;
  }

  async #call<T>(path: string, o: Parameters<typeof callJson>[3] = {}): Promise<T> {
    const token = await this.#auth();
    try {
      return await callJson<T>('campay', this.#fetch, `${this.#base}${path}`, {
        ...o,
        headers: { authorization: `Token ${token}` },
      });
    } catch (e) {
      if (e instanceof ProviderError && e.kind === 'rejected' && ERRORS[e.code])
        throw new ProviderError('campay', 'rejected', ERRORS[e.code]!);
      if (e instanceof ProviderError && e.kind === 'auth') this.#token = null;
      throw e;
    }
  }

  async create(i: CreateInput): Promise<CreateResult> {
    if (i.currency !== 'XAF' || !Number.isInteger(i.amountMinor) || i.amountMinor < 1)
      throw new ProviderError('campay', 'rejected', 'invalid_amount');
    if (this.c.env === 'demo' && i.amountMinor > CAMPAY_DEMO_MAX)
      throw new ProviderError('campay', 'rejected', 'demo_amount_limit');
    if (!i.phone) throw new ProviderError('campay', 'rejected', 'invalid_phone');
    const r = await this.#call<{ reference: string; ussd_code?: string; operator?: string }>(
      '/api/collect/',
      {
        method: 'POST',
        mutating: true,
        body: {
          amount: String(i.amountMinor),
          currency: 'XAF',
          from: i.phone.replace(/^\+/, ''),
          description: i.description.slice(0, 120),
          external_reference: i.paymentId,
        },
      },
    );
    if (!r?.reference) throw new ProviderError('campay', 'ambiguous', 'no_reference');
    return { externalRef: r.reference, status: 'pending', ussdCode: r.ussd_code, operator: r.operator };
  }

  async status(ref: string): Promise<StatusResult> {
    const t = await this.#call<CampayTx>(`/api/transaction/${encodeURIComponent(ref)}/`);
    return {
      externalRef: t.reference ?? ref,
      status: campayStatus(t.status),
      amountMinor: t.amount === undefined ? undefined : Number(t.amount),
      currency: t.currency,
      operatorRef: t.operator_reference,
      failureCode: t.code,
      paymentId: t.external_reference,
    };
  }

  async refund(p: {
    externalRef: string;
    amountMinor: number;
    currency: string;
    phone?: string | undefined;
    paymentId: string;
  }): Promise<RefundResult> {
    if (!p.phone) throw new ProviderError('campay', 'rejected', 'invalid_phone');
    const r = await this.#call<{ reference: string; status?: string }>('/api/withdraw/', {
      method: 'POST',
      mutating: true,
      body: {
        amount: String(p.amountMinor),
        currency: p.currency,
        to: p.phone.replace(/^\+/, ''),
        description: `Refund ${p.paymentId}`.slice(0, 120),
        external_reference: `refund:${p.paymentId}`,
      },
    });
    const s = campayStatus(r.status);
    return {
      externalRef: r.reference,
      status: s === 'succeeded' ? 'succeeded' : s === 'failed' ? 'failed' : 'pending',
    };
  }

  /** Callback query: status, reference, amount, currency, operator, code, operator_reference, external_reference, signature. */
  async parseWebhook(i: WebhookInput): Promise<WebhookEvent> {
    const q = i.query;
    const sig = q.signature;
    if (!sig || !q.reference) throw new ProviderError('campay', 'invalid_signature', 'missing_signature');
    try {
      await jwtVerify(sig, new TextEncoder().encode(this.c.webhookKey), { algorithms: ['HS256'] });
    } catch {
      throw new ProviderError('campay', 'invalid_signature', 'bad_signature');
    }
    const status = campayStatus(q.status);
    return {
      eventId: `${q.reference}:${(q.status ?? '').toUpperCase()}`,
      provider: 'campay',
      externalRef: q.reference,
      paymentId: q.external_reference,
      status,
      authoritative: false,
      type: `collect.${status}`,
    };
  }
}
