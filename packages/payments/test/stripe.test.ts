import Stripe from 'stripe';
import { describe, expect, it } from 'vitest';
import {
  mapStripeEvent,
  memoryStore,
  sandboxFetch,
  SANDBOX_HOSTS,
  sessionStatus,
  StripeAdapter,
} from '../src/index.js';
import { fixture, replay } from './replay.js';

const SECRET = 'whsec_test_fixture_secret';
const signed = (name: string, secret = SECRET) => {
  const body = JSON.stringify(fixture(name).body);
  return { body, sig: Stripe.webhooks.generateTestHeaderString({ payload: body, secret }) };
};
const adapter = (fetchFn?: (u: string, i?: RequestInit) => Promise<Response>) =>
  new StripeAdapter({
    secretKey: 'sk_test_not_real',
    webhookSecret: SECRET,
    fetch: fetchFn ?? replay({}).fetch,
    host: SANDBOX_HOSTS.stripe,
    protocol: 'https',
  });

describe('Stripe adapter: webhook replay', () => {
  it('accepts recorded events with a valid signature and maps them', async () => {
    const a = adapter();
    const c = signed('stripe-event-completed');
    expect(
      await a.parseWebhook({ headers: { 'stripe-signature': c.sig }, query: {}, rawBody: c.body }),
    ).toEqual({
      eventId: 'evt_1QxFixtureCompleted',
      provider: 'stripe',
      type: 'checkout.session.completed',
      externalRef: 'cs_test_a1FixtureSession',
      paymentId: '0195a4c2-7b1e-7000-8000-000000000003',
      status: 'succeeded',
      authoritative: true,
      providerPaymentRef: 'pi_3QxFixtureIntent',
    });
    const e = signed('stripe-event-expired');
    expect(
      (await a.parseWebhook({ headers: { 'Stripe-Signature': e.sig }, query: {}, rawBody: e.body })).status,
    ).toBe('expired');
    const f = signed('stripe-event-async-failed');
    expect(
      await a.parseWebhook({ headers: { 'stripe-signature': f.sig }, query: {}, rawBody: f.body }),
    ).toMatchObject({ status: 'failed', providerPaymentRef: 'pi_3QxFixtureIntent' });
    const r = signed('stripe-event-refunded');
    expect(
      await a.parseWebhook({ headers: { 'stripe-signature': r.sig }, query: {}, rawBody: r.body }),
    ).toMatchObject({ status: 'refunded', providerPaymentRef: 'pi_3QxFixtureIntent' });
    const o = signed('stripe-event-other');
    expect(
      await a.parseWebhook({ headers: { 'stripe-signature': o.sig }, query: {}, rawBody: o.body }),
    ).toEqual({
      eventId: 'evt_1QxFixtureOther',
      provider: 'stripe',
      type: 'customer.created',
      authoritative: true,
    });
  });
  it('rejects a wrong secret, a tampered body and a missing header', async () => {
    const a = adapter();
    const c = signed('stripe-event-completed', 'whsec_someone_else');
    await expect(
      a.parseWebhook({ headers: { 'stripe-signature': c.sig }, query: {}, rawBody: c.body }),
    ).rejects.toMatchObject({ kind: 'invalid_signature' });
    const ok = signed('stripe-event-completed');
    await expect(
      a.parseWebhook({
        headers: { 'stripe-signature': ok.sig },
        query: {},
        rawBody: ok.body.replace('15000', '1'),
      }),
    ).rejects.toMatchObject({ kind: 'invalid_signature' });
    await expect(a.parseWebhook({ headers: {}, query: {}, rawBody: ok.body })).rejects.toMatchObject({
      code: 'missing_signature',
    });
  });
  it('maps session states', () => {
    expect(sessionStatus({ status: 'complete', payment_status: 'paid' })).toBe('succeeded');
    expect(sessionStatus({ status: 'complete', payment_status: 'unpaid' })).toBe('pending');
    expect(sessionStatus({ status: 'expired', payment_status: 'unpaid' })).toBe('expired');
    expect(sessionStatus({ status: 'open', payment_status: 'unpaid' })).toBe('pending');
    expect(
      mapStripeEvent({
        id: 'e',
        type: 'charge.refunded',
        data: { object: { refunded: false, metadata: {}, payment_intent: null } },
      } as unknown as Stripe.Event).status,
    ).toBeUndefined();
  });
});

describe('Stripe adapter: API calls', () => {
  it('creates a Checkout Session with our id, idempotency key and a 1-hour expiry, then reads it back', async () => {
    const store = memoryStore();
    const seen: { url: string; headers: Headers; body: string }[] = [];
    const sbx = sandboxFetch(
      store,
      'https://app.example/en/billing/sandbox-checkout',
      () => 1_765_540_000_000,
    );
    const a = new StripeAdapter({
      secretKey: 'sk_test_x',
      webhookSecret: SECRET,
      host: SANDBOX_HOSTS.stripe,
      now: () => 1_765_540_000_000,
      fetch: async (u, i) => (
        seen.push({ url: u, headers: new Headers(i?.headers as HeadersInit), body: String(i?.body ?? '') }),
        sbx(u, i)
      ),
    });
    const c = await a.create({
      paymentId: 'pay-1',
      amountMinor: 15000,
      currency: 'XAF',
      method: 'card',
      description: 'Pro plan',
      returnUrl: 'https://app.example/ok',
      idempotencyKey: 'idem-1',
      email: 'owner@demo.example.com',
    });
    expect(c.status).toBe('pending');
    expect(c.checkoutUrl).toContain('/billing/sandbox-checkout?provider=stripe&ref=');
    expect(c.expiresAt?.getTime()).toBe((Math.floor(1_765_540_000_000 / 1000) + 3600) * 1000);
    expect(seen[0]!.headers.get('idempotency-key')).toBe('idem-1');
    const form = new URLSearchParams(seen[0]!.body);
    expect(form.get('client_reference_id')).toBe('pay-1');
    expect(form.get('line_items[0][price_data][currency]')).toBe('xaf');
    expect(form.get('customer_email')).toBe('owner@demo.example.com');
    expect(await a.status(c.externalRef!)).toMatchObject({
      status: 'pending',
      amountMinor: 15000,
      currency: 'XAF',
      paymentId: 'pay-1',
    });
  });
  it('wraps Stripe errors into failure kinds', async () => {
    const err = (status: number, type: string, code?: string) =>
      replay({
        'POST /v1/checkout/sessions': { status, body: { error: { type, code, message: 'x' } } },
        'GET /v1/checkout/sessions/cs_x': { status, body: { error: { type, code, message: 'x' } } },
      }).fetch;
    const input = {
      paymentId: 'p',
      amountMinor: 100,
      currency: 'XAF',
      method: 'card' as const,
      description: 'd',
      returnUrl: 'https://a.example',
      idempotencyKey: 'i',
    };
    await expect(adapter(err(401, 'invalid_request_error')).create(input)).rejects.toMatchObject({
      kind: 'auth',
    });
    await expect(
      adapter(err(400, 'invalid_request_error', 'amount_too_small')).create(input),
    ).rejects.toMatchObject({ kind: 'rejected', code: 'amount_too_small' });
    await expect(adapter(err(402, 'card_error', 'card_declined')).status('cs_x')).rejects.toMatchObject({
      kind: 'rejected',
      code: 'card_declined',
    });
    await expect(adapter(err(429, 'rate_limit_error')).status('cs_x')).rejects.toMatchObject({
      kind: 'throttled',
    });
    const down = new StripeAdapter({
      secretKey: 'sk',
      webhookSecret: SECRET,
      host: SANDBOX_HOSTS.stripe,
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    await expect(down.status('cs_x')).rejects.toMatchObject({ kind: 'ambiguous' });
  });
  it('refunds the session payment intent, and refuses unpaid sessions', async () => {
    const r = replay({
      'GET /v1/checkout/sessions/cs_paid': {
        status: 200,
        body: {
          id: 'cs_paid',
          object: 'checkout.session',
          payment_intent: 'pi_1',
          status: 'complete',
          payment_status: 'paid',
        },
      },
      'GET /v1/checkout/sessions/cs_open': {
        status: 200,
        body: { id: 'cs_open', object: 'checkout.session', payment_intent: null, status: 'open' },
      },
      'POST /v1/refunds': { status: 200, body: { id: 're_1', object: 'refund', status: 'pending' } },
    });
    const a = adapter(r.fetch);
    expect(await a.refund({ externalRef: 'cs_paid', amountMinor: 5000 })).toEqual({
      externalRef: 're_1',
      status: 'pending',
    });
    expect(new URLSearchParams(r.calls.at(-1)!.body).get('payment_intent')).toBe('pi_1');
    await expect(a.refund({ externalRef: 'cs_open', amountMinor: 5000 })).rejects.toMatchObject({
      code: 'not_paid',
    });
  });
});
