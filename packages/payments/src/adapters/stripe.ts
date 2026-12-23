/**
 * Stripe (cards, through DigiSol's foreign entity): behind the STRIPE_ENABLED flag until that entity's country is
 * settled. Hosted Checkout Sessions; the API version is the one this SDK release is built for. Signed webhook events
 * are authoritative.
 */
import Stripe from 'stripe';
import { ProviderError } from '../errors.js';
import { header } from '../http.js';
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

export interface StripeConfig {
  secretKey: string;
  webhookSecret: string;
  fetch?: FetchFn;
  /** Stripe API host override (fixtures, sandbox) */
  host?: string;
  port?: number;
  protocol?: 'http' | 'https';
  now?: () => number;
}

export function sessionStatus(s: Pick<Stripe.Checkout.Session, 'status' | 'payment_status'>): Status {
  if (s.status === 'complete' && (s.payment_status === 'paid' || s.payment_status === 'no_payment_required'))
    return 'succeeded';
  if (s.status === 'expired') return 'expired';
  return 'pending';
}

function wrap(e: unknown): never {
  if (
    e instanceof Stripe.errors.StripeAuthenticationError ||
    e instanceof Stripe.errors.StripePermissionError
  )
    throw new ProviderError('stripe', 'auth', 'credentials_refused');
  if (e instanceof Stripe.errors.StripeRateLimitError)
    throw new ProviderError('stripe', 'throttled', 'rate_limited');
  if (e instanceof Stripe.errors.StripeConnectionError)
    throw new ProviderError('stripe', 'ambiguous', 'no_response');
  if (e instanceof Stripe.errors.StripeCardError || e instanceof Stripe.errors.StripeInvalidRequestError)
    throw new ProviderError('stripe', 'rejected', (e as Stripe.errors.StripeError).code ?? 'rejected');
  if (e instanceof Stripe.errors.StripeError)
    throw new ProviderError('stripe', 'ambiguous', 'provider_error');
  throw e;
}

/** Pinned Stripe API version (matches the stripe SDK in the lockfile; change both together). */
export const STRIPE_API_VERSION = '2026-11-18.endive' as const;

export class StripeAdapter implements PaymentAdapter {
  readonly provider = 'stripe' as const;
  readonly methods = ['card'] as const;
  readonly stripe: Stripe;

  constructor(private readonly c: StripeConfig) {
    this.stripe = new Stripe(c.secretKey, {
      apiVersion: STRIPE_API_VERSION,
      maxNetworkRetries: 2,
      timeout: 20_000,
      ...(c.fetch ? { httpClient: Stripe.createFetchHttpClient(c.fetch as typeof fetch) } : {}),
      ...(c.host ? { host: c.host, port: c.port, protocol: c.protocol ?? 'https' } : {}),
    });
  }

  async create(i: CreateInput): Promise<CreateResult> {
    const now = this.c.now?.() ?? Date.now();
    try {
      const s = await this.stripe.checkout.sessions.create(
        {
          mode: 'payment',
          client_reference_id: i.paymentId,
          metadata: { paymentId: i.paymentId },
          payment_intent_data: { metadata: { paymentId: i.paymentId } },
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: i.currency.toLowerCase(),
                unit_amount: i.amountMinor,
                product_data: { name: i.description.slice(0, 120) },
              },
            },
          ],
          success_url: i.returnUrl,
          cancel_url: i.cancelUrl ?? i.returnUrl,
          ...(i.email ? { customer_email: i.email } : {}),
          // 1 hour; the shortest Stripe allows is 30 minutes
          expires_at: Math.floor(now / 1000) + 3600,
        },
        { idempotencyKey: i.idempotencyKey },
      );
      return {
        externalRef: s.id,
        status: 'pending',
        checkoutUrl: s.url ?? undefined,
        expiresAt: s.expires_at ? new Date(s.expires_at * 1000) : undefined,
      };
    } catch (e) {
      return wrap(e);
    }
  }

  async status(id: string): Promise<StatusResult> {
    try {
      const s = await this.stripe.checkout.sessions.retrieve(id);
      return {
        externalRef: s.id,
        status: sessionStatus(s),
        amountMinor: s.amount_total ?? undefined,
        currency: s.currency?.toUpperCase(),
        paymentId: s.client_reference_id ?? s.metadata?.paymentId,
      };
    } catch (e) {
      return wrap(e);
    }
  }

  async refund(p: { externalRef: string; amountMinor: number }): Promise<RefundResult> {
    try {
      const s = await this.stripe.checkout.sessions.retrieve(p.externalRef);
      const pi = typeof s.payment_intent === 'string' ? s.payment_intent : s.payment_intent?.id;
      if (!pi) throw new ProviderError('stripe', 'rejected', 'not_paid');
      const r = await this.stripe.refunds.create(
        { payment_intent: pi, amount: p.amountMinor },
        { idempotencyKey: `refund:${p.externalRef}:${p.amountMinor}` },
      );
      return {
        externalRef: r.id,
        status: r.status === 'succeeded' ? 'succeeded' : r.status === 'failed' ? 'failed' : 'pending',
      };
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      return wrap(e);
    }
  }

  async parseWebhook(i: WebhookInput): Promise<WebhookEvent> {
    const sig = header(i.headers, 'stripe-signature');
    if (!sig) throw new ProviderError('stripe', 'invalid_signature', 'missing_signature');
    let ev: Stripe.Event;
    try {
      ev = await this.stripe.webhooks.constructEventAsync(i.rawBody, sig, this.c.webhookSecret);
    } catch {
      throw new ProviderError('stripe', 'invalid_signature', 'bad_signature');
    }
    return mapStripeEvent(ev);
  }
}

export function mapStripeEvent(ev: Stripe.Event): WebhookEvent {
  const base = { eventId: ev.id, provider: 'stripe' as const, type: ev.type };
  switch (ev.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
    case 'checkout.session.async_payment_failed':
    case 'checkout.session.expired': {
      const s = ev.data.object;
      const status: Status =
        ev.type === 'checkout.session.async_payment_failed' ? 'failed' : sessionStatus(s);
      const pi = typeof s.payment_intent === 'string' ? s.payment_intent : s.payment_intent?.id;
      return {
        ...base,
        externalRef: s.id,
        paymentId: s.client_reference_id ?? s.metadata?.paymentId,
        status,
        authoritative: true,
        providerPaymentRef: pi ?? undefined,
      };
    }
    case 'charge.refunded': {
      const c = ev.data.object;
      const pi = typeof c.payment_intent === 'string' ? c.payment_intent : c.payment_intent?.id;
      return {
        ...base,
        paymentId: c.metadata?.paymentId,
        status: c.refunded ? 'refunded' : undefined,
        authoritative: true,
        providerPaymentRef: pi ?? undefined,
      };
    }
    default:
      return { ...base, authoritative: true };
  }
}
