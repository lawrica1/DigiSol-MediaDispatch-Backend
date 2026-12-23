import { describe, expect, it } from 'vitest';
import {
  CampayAdapter,
  FapshiAdapter,
  memoryStore,
  PaymentRouter,
  ProviderError,
  sandboxComplete,
  sandboxFetch,
  sandboxLookup,
  SANDBOX_APPROVE_MS,
  SANDBOX_HOSTS,
  SANDBOX_WEBHOOK,
  StripeAdapter,
  type PaymentAdapter,
} from '../src/index.js';

const input = {
  paymentId: 'pay-9',
  amountMinor: 500,
  currency: 'XAF',
  method: 'mtn_momo' as const,
  phone: '+237677777777',
  description: 'Credits',
  returnUrl: 'https://app.example/back',
  idempotencyKey: 'k',
};

function fake(provider: 'campay' | 'fapshi', impl: Partial<PaymentAdapter>): PaymentAdapter {
  return {
    provider,
    methods: ['mtn_momo', 'orange_money'],
    create: async () => ({ externalRef: `${provider}-ref`, status: 'pending' }),
    status: async () => ({ externalRef: 'x', status: 'pending' }),
    parseWebhook: async () => {
      throw new Error('n/a');
    },
    ...impl,
  } as PaymentAdapter;
}

describe('router and failover', () => {
  it('plans Campay then Fapshi for mobile money and Stripe for cards only when enabled', () => {
    const r = new PaymentRouter(
      { campay: fake('campay', {}), fapshi: fake('fapshi', {}) },
      { stripeEnabled: false },
    );
    expect(r.plan('mtn_momo')).toEqual(['campay', 'fapshi']);
    expect(r.plan('orange_money', 'fapshi')).toEqual(['fapshi', 'campay']);
    expect(r.plan('card')).toEqual([]);
    expect(r.available()).toEqual(['mtn_momo', 'orange_money']);
  });
  it('fails over only when the request was not sent', async () => {
    const r = new PaymentRouter({
      campay: fake('campay', {
        create: async () => {
          throw new ProviderError('campay', 'not_sent', 'unreachable');
        },
      }),
      fapshi: fake('fapshi', {}),
    });
    const res = await r.create(input);
    expect(res.provider).toBe('fapshi');
    expect(res.attempts).toEqual([
      { provider: 'campay', outcome: 'not_sent', code: 'unreachable' },
      { provider: 'fapshi', outcome: 'created' },
    ]);
  });
  it('never fails over on an ambiguous failure; keeps the payment open', async () => {
    let fapshiCalled = false;
    const r = new PaymentRouter({
      campay: fake('campay', {
        create: async () => {
          throw new ProviderError('campay', 'ambiguous', 'no_response');
        },
      }),
      fapshi: fake('fapshi', {
        create: async () => {
          fapshiCalled = true;
          return { externalRef: 'f', status: 'pending' };
        },
      }),
    });
    const res = await r.create(input);
    expect(res).toMatchObject({
      provider: 'campay',
      ambiguous: true,
      result: { externalRef: null, status: 'pending' },
    });
    expect(fapshiCalled).toBe(false);
  });
  it('looks Fapshi up by our id after a timeout', async () => {
    const amb = async () => {
      throw new ProviderError('fapshi', 'ambiguous', 'no_response');
    };
    const found = new PaymentRouter({
      fapshi: fake('fapshi', {
        create: amb,
        findByPaymentId: async () => ({ externalRef: 'FX1', status: 'pending' }),
      }),
    });
    expect(await found.create(input)).toMatchObject({
      provider: 'fapshi',
      ambiguous: false,
      result: { externalRef: 'FX1' },
      attempts: [{ outcome: 'found_after_timeout' }],
    });
    const none = new PaymentRouter({
      fapshi: fake('fapshi', { create: amb, findByPaymentId: async () => null }),
    });
    expect((await none.create(input)).ambiguous).toBe(true);
    const broken = new PaymentRouter({
      fapshi: fake('fapshi', {
        create: amb,
        findByPaymentId: async () => {
          throw new Error('down');
        },
      }),
    });
    expect((await broken.create(input)).ambiguous).toBe(true);
  });
  it('stops on a rejection and reports attempts; throws when nothing can take the method', async () => {
    const r = new PaymentRouter({
      campay: fake('campay', {
        create: async () => {
          throw new ProviderError('campay', 'rejected', 'invalid_phone');
        },
      }),
      fapshi: fake('fapshi', {}),
    });
    await expect(r.create(input)).rejects.toMatchObject({
      code: 'invalid_phone',
      attempts: [{ provider: 'campay', outcome: 'rejected', code: 'invalid_phone' }],
    });
    const auth = new PaymentRouter({
      campay: fake('campay', {
        create: async () => {
          throw new ProviderError('campay', 'auth', 'credentials_refused');
        },
      }),
    });
    await expect(auth.create(input)).rejects.toMatchObject({ attempts: [{ outcome: 'error' }] });
    const down = new PaymentRouter({
      campay: fake('campay', {
        create: async () => {
          throw new ProviderError('campay', 'not_sent', 'unreachable');
        },
      }),
    });
    await expect(down.create(input)).rejects.toMatchObject({ kind: 'not_sent' });
    await expect(new PaymentRouter({}).create({ ...input, method: 'card' })).rejects.toMatchObject({
      code: 'method_unavailable',
    });
    const odd = new PaymentRouter({
      campay: fake('campay', {
        create: async () => {
          throw new Error('bug');
        },
      }),
    });
    await expect(odd.create(input)).rejects.toThrow('bug');
  });
});

describe('sandbox providers through the real adapters', () => {
  const setup = () => {
    let t = 1_765_540_000_000;
    const clock = { now: () => t, advance: (ms: number) => (t += ms) };
    const store = memoryStore();
    const f = sandboxFetch(store, 'https://app.example/en/billing/sandbox-checkout', clock.now);
    const campay = new CampayAdapter({
      env: 'live',
      username: 'sbx',
      password: 'sbx',
      webhookKey: SANDBOX_WEBHOOK.campayKey,
      baseUrl: SANDBOX_HOSTS.campay,
      fetch: f,
      now: clock.now,
    });
    const fapshi = new FapshiAdapter({
      env: 'live',
      apiUser: 'sbx',
      apiKey: 'sbx',
      webhookSecret: SANDBOX_WEBHOOK.fapshiSecret,
      directPay: true,
      baseUrl: SANDBOX_HOSTS.fapshi,
      fetch: f,
      now: clock.now,
    });
    const link = new FapshiAdapter({
      env: 'live',
      apiUser: 'sbx',
      apiKey: 'sbx',
      webhookSecret: SANDBOX_WEBHOOK.fapshiSecret,
      directPay: false,
      baseUrl: SANDBOX_HOSTS.fapshi,
      fetch: f,
      now: clock.now,
    });
    const stripe = new StripeAdapter({
      secretKey: 'sk_test_sbx',
      webhookSecret: SANDBOX_WEBHOOK.stripeSecret,
      host: SANDBOX_HOSTS.stripe,
      fetch: f,
      now: clock.now,
    });
    return { clock, store, f, campay, fapshi, link, stripe };
  };
  it('Campay push: approves after the payer delay; a number ending in 0 declines', async () => {
    const s = setup();
    const ok = await s.campay.create(input);
    expect((await s.campay.status(ok.externalRef!)).status).toBe('pending');
    s.clock.advance(SANDBOX_APPROVE_MS);
    expect(await s.campay.status(ok.externalRef!)).toMatchObject({ status: 'succeeded', paymentId: 'pay-9' });
    const no = await s.campay.create({ ...input, phone: '+237677777770' });
    s.clock.advance(SANDBOX_APPROVE_MS);
    expect((await s.campay.status(no.externalRef!)).status).toBe('failed');
    await expect(s.campay.create({ ...input, phone: '+23712' })).rejects.toMatchObject({
      code: 'invalid_phone',
    });
    await expect(s.campay.status('nope')).rejects.toMatchObject({ kind: 'rejected' });
    expect(
      (
        await s.campay.refund({
          externalRef: ok.externalRef!,
          amountMinor: 500,
          currency: 'XAF',
          phone: '+237677777777',
          paymentId: 'pay-9',
        })
      ).status,
    ).toBe('succeeded');
  });
  it('Fapshi push and hosted link, completed on the sandbox checkout page, and expiry', async () => {
    const s = setup();
    const push = await s.fapshi.create({ ...input, phone: '+237699999990', method: 'orange_money' });
    s.clock.advance(SANDBOX_APPROVE_MS);
    expect((await s.fapshi.status(push.externalRef!)).status).toBe('failed');
    const l = await s.link.create(input);
    expect(l.checkoutUrl).toContain('provider=fapshi');
    expect((await sandboxLookup(s.store, l.externalRef!))?.status).toBe('CREATED');
    expect((await sandboxComplete(s.store, l.externalRef!, true))?.record.status).toBe('SUCCESSFUL');
    expect((await s.link.status(l.externalRef!)).status).toBe('succeeded');
    expect((await sandboxComplete(s.store, l.externalRef!, false))?.record.status).toBe('SUCCESSFUL');
    const l2 = await s.link.create(input);
    await s.link.expire(l2.externalRef!);
    expect((await s.link.status(l2.externalRef!)).status).toBe('expired');
    const l3 = await s.link.create(input);
    s.clock.advance(25 * 3600_000);
    expect((await s.link.status(l3.externalRef!)).status).toBe('expired');
    expect(await s.link.findByPaymentId('pay-9')).toBeNull();
    expect(await sandboxComplete(s.store, 'missing', true)).toBeNull();
    await expect(s.link.create({ ...input, amountMinor: 100 })).resolves.toBeTruthy();
  });
  it('Stripe Checkout: completing produces a signed webhook the adapter accepts', async () => {
    const s = setup();
    const c = await s.stripe.create({ ...input, method: 'card', currency: 'XAF', amountMinor: 15000 });
    const done = await sandboxComplete(s.store, c.externalRef!, true, s.clock.now);
    const ev = await s.stripe.parseWebhook({
      headers: { 'stripe-signature': done!.stripeWebhook!.signature },
      query: {},
      rawBody: done!.stripeWebhook!.body,
    });
    expect(ev).toMatchObject({
      type: 'checkout.session.completed',
      status: 'succeeded',
      paymentId: 'pay-9',
      authoritative: true,
    });
    expect((await s.stripe.status(c.externalRef!)).status).toBe('succeeded');
    const c2 = await s.stripe.create({ ...input, method: 'card', amountMinor: 15000 });
    const declined = await sandboxComplete(s.store, c2.externalRef!, false, s.clock.now);
    expect(declined!.stripeWebhook!.body).toContain('checkout.session.expired');
    expect((await s.stripe.refund({ externalRef: c.externalRef!, amountMinor: 15000 })).status).toBe(
      'succeeded',
    );
    await expect(s.stripe.status('cs_missing')).rejects.toMatchObject({ kind: 'rejected' });
  });
  it('answers unknown hosts as unreachable and unknown routes as 404', async () => {
    const s = setup();
    await expect(s.f('https://elsewhere.example/x')).rejects.toThrow('fetch failed');
    expect((await s.f(`${SANDBOX_HOSTS.campay}/nope`)).status).toBe(404);
    expect((await s.f(`${SANDBOX_HOSTS.fapshi}/nope`)).status).toBe(404);
    expect((await s.f(`https://${SANDBOX_HOSTS.stripe}/v1/nope`)).status).toBe(404);
    expect(
      (
        await s.f(`${SANDBOX_HOSTS.campay}/api/collect/`, {
          method: 'POST',
          body: JSON.stringify({ from: '237677777777', amount: 0 }),
        })
      ).status,
    ).toBe(400);
    expect((await s.f(`${SANDBOX_HOSTS.fapshi}/payment-status/none`)).status).toBe(404);
    expect(
      (
        await s.f(`${SANDBOX_HOSTS.fapshi}/initiate-pay`, {
          method: 'POST',
          body: JSON.stringify({ amount: 50 }),
        })
      ).status,
    ).toBe(400);
  });
});
