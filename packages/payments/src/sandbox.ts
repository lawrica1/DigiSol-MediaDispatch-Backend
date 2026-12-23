/**
 * Sandbox providers: an in-process stand-in for the Campay, Fapshi and Stripe HTTP APIs, used in development, E2E and
 * demos (PAYMENTS_MODE=sandbox, refused in production). It speaks the same wire format as the real APIs, so the real
 * adapters run unchanged on top of it. No money moves.
 *
 * Outcomes follow the Campay demo numbers: a number ending in 0 (237677777770, 237699999990) fails, any other number
 * succeeds about 3 seconds after the request (the payer "approves on the phone"). Hosted pages (Fapshi links, Stripe
 * Checkout) point to the app's own sandbox checkout page, where the tester chooses pay or decline.
 */
import Stripe from 'stripe';
import type { FetchFn, Provider } from './types.js';

export interface SandboxRecord {
  provider: Provider;
  ref: string;
  paymentId: string;
  amount: number;
  currency: string;
  phone?: string | undefined;
  /** what the payer will do */
  outcome: 'approve' | 'decline' | 'hosted';
  status: 'PENDING' | 'SUCCESSFUL' | 'FAILED' | 'EXPIRED' | 'CREATED';
  createdAt: number;
  expiresAt: number;
  description: string;
}

/** Where sandbox records live: Redis in the app (the API creates, the worker reconciles), a Map in tests. */
export interface SandboxStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSec: number): Promise<unknown>;
}

export function memoryStore(): SandboxStore {
  const m = new Map<string, string>();
  return {
    get: async (k) => m.get(k) ?? null,
    set: async (k, v) => m.set(k, v),
  };
}

export const SANDBOX_HOSTS = {
  campay: 'https://campay.sandbox.invalid',
  fapshi: 'https://fapshi.sandbox.invalid',
  stripe: 'stripe.sandbox.invalid',
} as const;
export const SANDBOX_WEBHOOK = {
  campayKey: 'sandbox-campay-webhook-key',
  fapshiSecret: 'sandbox-fapshi-secret',
  stripeSecret: 'whsec_sandbox_only',
};
export const SANDBOX_APPROVE_MS = 3000;

const KEY = (ref: string) => `pay:sbx:${ref}`;
const rand = () => Math.random().toString(36).slice(2, 10);

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function stripeSession(r: SandboxRecord, checkoutBase: string) {
  const status = r.status === 'SUCCESSFUL' ? 'complete' : r.status === 'EXPIRED' ? 'expired' : 'open';
  return {
    id: r.ref,
    object: 'checkout.session',
    status,
    payment_status: r.status === 'SUCCESSFUL' ? 'paid' : 'unpaid',
    amount_total: r.amount,
    currency: r.currency.toLowerCase(),
    client_reference_id: r.paymentId,
    metadata: { paymentId: r.paymentId },
    payment_intent: r.status === 'SUCCESSFUL' ? `pi_sbx_${r.ref.slice(-10)}` : null,
    url: status === 'open' ? `${checkoutBase}?provider=stripe&ref=${encodeURIComponent(r.ref)}` : null,
    expires_at: Math.floor(r.expiresAt / 1000),
    livemode: false,
  };
}

/**
 * A fetch that answers for the three providers. `checkoutBase` is the app's sandbox checkout page
 * (e.g. https://app.example/en/billing/sandbox-checkout).
 */
export function sandboxFetch(
  store: SandboxStore,
  checkoutBase: string,
  now: () => number = Date.now,
): FetchFn {
  const load = async (ref: string): Promise<SandboxRecord | null> => {
    const v = await store.get(KEY(ref));
    if (!v) return null;
    const r = JSON.parse(v) as SandboxRecord;
    // push payments resolve on their own after the payer "approves"
    if (r.status === 'PENDING' && r.outcome !== 'hosted' && now() - r.createdAt >= SANDBOX_APPROVE_MS) {
      r.status = r.outcome === 'approve' ? 'SUCCESSFUL' : 'FAILED';
      await save(r);
    }
    if ((r.status === 'PENDING' || r.status === 'CREATED') && now() > r.expiresAt) {
      r.status = 'EXPIRED';
      await save(r);
    }
    return r;
  };
  const save = (r: SandboxRecord) => store.set(KEY(r.ref), JSON.stringify(r), 7 * 86400);
  const outcomeFor = (phone: string | undefined) => (phone && /0$/.test(phone) ? 'decline' : 'approve');

  return async (input, init) => {
    const url = new URL(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const raw = typeof init?.body === 'string' ? init.body : '';
    const body = (() => {
      try {
        return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        return Object.fromEntries(new URLSearchParams(raw));
      }
    })();
    const path = url.pathname;

    // ── Campay ───────────────────────────────────────────────────────────────
    if (url.origin === SANDBOX_HOSTS.campay) {
      if (path === '/api/token/' && method === 'POST')
        return json(200, { token: `sbx-${rand()}`, expires_in: 3600 });
      if (path === '/api/collect/' && method === 'POST') {
        const from = String(body.from ?? '');
        if (!/^2376\d{8}$/.test(from)) return json(400, { message: 'Invalid phone', error_code: 'ER101' });
        const amount = Number(body.amount);
        if (!Number.isInteger(amount) || amount < 1)
          return json(400, { message: 'Invalid amount', error_code: 'ER201' });
        const r: SandboxRecord = {
          provider: 'campay',
          ref: `sbx-cp-${now().toString(36)}-${rand()}`,
          paymentId: String(body.external_reference ?? ''),
          amount,
          currency: 'XAF',
          phone: from,
          outcome: outcomeFor(from),
          status: 'PENDING',
          createdAt: now(),
          expiresAt: now() + 10 * 60_000,
          description: String(body.description ?? ''),
        };
        await save(r);
        return json(200, {
          reference: r.ref,
          ussd_code: from.startsWith('2376') && /^23769/.test(from) ? '#150*50#' : '*126#',
          operator: /^23769/.test(from) ? 'orange' : 'mtn',
        });
      }
      const m = /^\/api\/transaction\/([^/]+)\/$/.exec(path);
      if (m && method === 'GET') {
        const r = await load(decodeURIComponent(m[1]!));
        if (!r) return json(404, { message: 'Not found' });
        return json(200, {
          reference: r.ref,
          status: r.status === 'EXPIRED' ? 'FAILED' : r.status,
          amount: r.amount,
          currency: 'XAF',
          operator: 'mtn',
          code: r.status === 'FAILED' ? 'CP-DECLINED' : '',
          operator_reference: r.status === 'SUCCESSFUL' ? `OP${r.ref.slice(-8)}` : '',
          external_reference: r.paymentId,
        });
      }
      if (path === '/api/withdraw/' && method === 'POST')
        return json(200, { reference: `sbx-cpw-${rand()}`, status: 'SUCCESSFUL' });
      return json(404, { message: 'Not found' });
    }

    // ── Fapshi ───────────────────────────────────────────────────────────────
    if (url.origin === SANDBOX_HOSTS.fapshi) {
      if ((path === '/initiate-pay' || path === '/direct-pay') && method === 'POST') {
        const amount = Number(body.amount);
        if (!Number.isInteger(amount) || amount < 100)
          return json(400, { message: 'amount must be at least 100' });
        const direct = path === '/direct-pay';
        const phone = direct ? `237${String(body.phone ?? '')}` : undefined;
        const r: SandboxRecord = {
          provider: 'fapshi',
          ref: `sbxfp${now().toString(36)}${rand()}`,
          paymentId: String(body.externalId ?? ''),
          amount,
          currency: 'XAF',
          phone,
          outcome: direct ? outcomeFor(phone) : 'hosted',
          status: direct ? 'PENDING' : 'CREATED',
          createdAt: now(),
          expiresAt: now() + 24 * 3600_000,
          description: String(body.message ?? ''),
        };
        await save(r);
        return json(
          200,
          direct
            ? {
                message: 'Request successful',
                transId: r.ref,
                dateInitiated: new Date(r.createdAt).toISOString(),
              }
            : {
                message: 'Request successful',
                link: `${checkoutBase}?provider=fapshi&ref=${r.ref}`,
                transId: r.ref,
                dateInitiated: new Date(r.createdAt).toISOString(),
              },
        );
      }
      const m = /^\/payment-status\/([^/]+)$/.exec(path);
      if (m && method === 'GET') {
        const r = await load(decodeURIComponent(m[1]!));
        if (!r) return json(404, { message: 'Transaction not found' });
        return json(200, {
          transId: r.ref,
          status: r.status,
          medium: 'mobile money',
          amount: r.amount,
          externalId: r.paymentId,
          userId: r.paymentId,
          financialTransId: r.status === 'SUCCESSFUL' ? `FT${r.ref.slice(-8)}` : undefined,
          dateInitiated: new Date(r.createdAt).toISOString(),
        });
      }
      const t = /^\/transaction\/([^/]+)$/.exec(path);
      if (t && method === 'GET') return json(200, []);
      if (path === '/expire-pay' && method === 'POST') {
        const r = await load(String(body.transId ?? ''));
        if (r && (r.status === 'CREATED' || r.status === 'PENDING')) {
          r.status = 'EXPIRED';
          await save(r);
        }
        return json(200, { message: 'ok' });
      }
      return json(404, { message: 'Not found' });
    }

    // ── Stripe ───────────────────────────────────────────────────────────────
    if (url.hostname === SANDBOX_HOSTS.stripe) {
      if (path === '/v1/checkout/sessions' && method === 'POST') {
        const r: SandboxRecord = {
          provider: 'stripe',
          ref: `cs_test_sbx${now().toString(36)}${rand()}`,
          paymentId: String(body.client_reference_id ?? ''),
          amount: Number(body['line_items[0][price_data][unit_amount]']),
          currency: String(body['line_items[0][price_data][currency]'] ?? 'xaf').toUpperCase(),
          outcome: 'hosted',
          status: 'CREATED',
          createdAt: now(),
          expiresAt: Number(body.expires_at ?? 0) * 1000 || now() + 3600_000,
          description: String(body['line_items[0][price_data][product_data][name]'] ?? ''),
        };
        await save(r);
        return json(200, stripeSession(r, checkoutBase));
      }
      const m = /^\/v1\/checkout\/sessions\/([^/]+)$/.exec(path);
      if (m && method === 'GET') {
        const r = await load(decodeURIComponent(m[1]!));
        if (!r)
          return json(404, {
            error: {
              type: 'invalid_request_error',
              code: 'resource_missing',
              message: 'No such checkout session',
            },
          });
        return json(200, stripeSession(r, checkoutBase));
      }
      if (path === '/v1/refunds' && method === 'POST')
        return json(200, {
          id: `re_sbx_${rand()}`,
          object: 'refund',
          status: 'succeeded',
          amount: Number(body.amount),
        });
      return json(404, { error: { type: 'invalid_request_error', message: 'Unknown sandbox route' } });
    }
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
  };
}

/** What the sandbox checkout page shows. */
export async function sandboxLookup(store: SandboxStore, ref: string): Promise<SandboxRecord | null> {
  const v = await store.get(KEY(ref));
  return v ? (JSON.parse(v) as SandboxRecord) : null;
}

/**
 * The tester pays or declines on the sandbox checkout page. For Stripe this returns a webhook body and a valid
 * Stripe-Signature header (signed with the sandbox secret), so the payment completes through the real webhook path.
 */
export async function sandboxComplete(
  store: SandboxStore,
  ref: string,
  pay: boolean,
  now: () => number = Date.now,
): Promise<{ record: SandboxRecord; stripeWebhook?: { body: string; signature: string } } | null> {
  const v = await store.get(KEY(ref));
  if (!v) return null;
  const r = JSON.parse(v) as SandboxRecord;
  if (r.status !== 'CREATED' && r.status !== 'PENDING') return { record: r };
  r.status = pay ? 'SUCCESSFUL' : r.provider === 'stripe' ? 'EXPIRED' : 'FAILED';
  await store.set(KEY(r.ref), JSON.stringify(r), 7 * 86400);
  if (r.provider !== 'stripe') return { record: r };
  const session = stripeSession(r, '');
  const event = {
    id: `evt_sbx_${r.ref.slice(-12)}_${pay ? 'paid' : 'exp'}`,
    object: 'event',
    api_version: null,
    created: Math.floor(now() / 1000),
    livemode: false,
    type: pay ? 'checkout.session.completed' : 'checkout.session.expired',
    data: { object: session },
  };
  const body = JSON.stringify(event);
  const signature = Stripe.webhooks.generateTestHeaderString({
    payload: body,
    secret: SANDBOX_WEBHOOK.stripeSecret,
    timestamp: Math.floor(Date.now() / 1000),
  });
  // the signature is checked against the real clock (5-minute tolerance), whatever clock the caller uses
  return { record: r, stripeWebhook: { body, signature } };
}
