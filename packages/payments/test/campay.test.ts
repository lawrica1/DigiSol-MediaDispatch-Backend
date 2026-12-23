import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { CampayAdapter, campayStatus, ProviderError } from '../src/index.js';
import { fixture, refused, replay, timedOut } from './replay.js';

const KEY = 'test-webhook-key-not-real';
const base = { env: 'demo' as const, username: 'u', password: 'p', webhookKey: KEY };
const input = {
  paymentId: '0195a4c2-7b1e-7000-8000-000000000001',
  amountMinor: 25,
  currency: 'XAF',
  method: 'mtn_momo' as const,
  phone: '+237677777777',
  description: 'AI credits',
  returnUrl: 'https://app.example/x',
  idempotencyKey: 'k1',
};

describe('Campay adapter (demo replay)', () => {
  it('gets a token once, collects and polls status', async () => {
    const r = replay({
      'POST /api/token/': fixture('campay-token'),
      'POST /api/collect/': fixture('campay-collect'),
      'GET /api/transaction/bcedde9b-62a7-4421-96ac-2e6179552a1a/': [
        fixture('campay-tx-pending'),
        fixture('campay-tx-successful'),
      ],
    });
    const a = new CampayAdapter({ ...base, fetch: r.fetch });
    const c = await a.create(input);
    expect(c).toEqual({
      externalRef: 'bcedde9b-62a7-4421-96ac-2e6179552a1a',
      status: 'pending',
      ussdCode: '*126#',
      operator: 'MTN',
    });
    const sent = JSON.parse(r.calls[1]!.body);
    expect(sent).toEqual({
      amount: '25',
      currency: 'XAF',
      from: '237677777777',
      description: 'AI credits',
      external_reference: input.paymentId,
    });
    expect(r.calls[1]!.headers.authorization).toMatch(/^Token /);
    expect((await a.status(c.externalRef!)).status).toBe('pending');
    const done = await a.status(c.externalRef!);
    expect(done).toMatchObject({
      status: 'succeeded',
      amountMinor: 25,
      operatorRef: '1880106956',
      paymentId: input.paymentId,
    });
    expect(r.calls.filter((x) => x.path === '/api/token/')).toHaveLength(1);
  });
  it('maps Campay error codes and refuses bad input locally', async () => {
    const r = replay({
      'POST /api/token/': fixture('campay-token'),
      'POST /api/collect/': [fixture('campay-collect-er101'), fixture('campay-collect-er301')],
    });
    const a = new CampayAdapter({ ...base, fetch: r.fetch });
    await expect(a.create(input)).rejects.toMatchObject({ kind: 'rejected', code: 'invalid_phone' });
    await expect(a.create(input)).rejects.toMatchObject({ kind: 'rejected', code: 'insufficient_balance' });
    await expect(a.create({ ...input, amountMinor: 101 })).rejects.toMatchObject({
      code: 'demo_amount_limit',
    });
    await expect(a.create({ ...input, amountMinor: 10.5 })).rejects.toMatchObject({ code: 'invalid_amount' });
    await expect(a.create({ ...input, phone: undefined })).rejects.toMatchObject({ code: 'invalid_phone' });
    const live = new CampayAdapter({
      ...base,
      env: 'live',
      fetch: replay({
        'POST /api/token/': fixture('campay-token'),
        'POST /api/collect/': fixture('campay-collect'),
      }).fetch,
    });
    expect((await live.create({ ...input, amountMinor: 5000 })).status).toBe('pending');
  });
  it('classifies transport failures: refused = not sent, timeout = ambiguous', async () => {
    await expect(new CampayAdapter({ ...base, fetch: refused }).create(input)).rejects.toMatchObject({
      kind: 'not_sent',
    });
    let n = 0;
    const tok = replay({ 'POST /api/token/': fixture('campay-token') });
    const half = async (u: string, i?: RequestInit) => (n++ === 0 ? tok.fetch(u, i) : timedOut(u, i));
    await expect(new CampayAdapter({ ...base, fetch: half }).create(input)).rejects.toMatchObject({
      kind: 'ambiguous',
    });
    const r5 = replay({
      'POST /api/token/': fixture('campay-token'),
      'POST /api/collect/': { status: 502, body: {} },
      'GET /api/transaction/x/': { status: 503, body: {} },
    });
    const a5 = new CampayAdapter({ ...base, fetch: r5.fetch });
    await expect(a5.create(input)).rejects.toMatchObject({ kind: 'ambiguous' });
    await expect(a5.status('x')).rejects.toMatchObject({ kind: 'throttled' });
  });
  it('drops a refused token and fetches a new one next time', async () => {
    const r = replay({
      'POST /api/token/': fixture('campay-token'),
      'GET /api/transaction/r/': [
        { status: 401, body: { detail: 'bad token' } },
        fixture('campay-tx-failed'),
      ],
    });
    const a = new CampayAdapter({ ...base, fetch: r.fetch });
    await expect(a.status('r')).rejects.toMatchObject({ kind: 'auth' });
    expect((await a.status('r')).status).toBe('failed');
    expect(r.calls.filter((x) => x.path === '/api/token/')).toHaveLength(2);
    await expect(
      new CampayAdapter({
        ...base,
        fetch: replay({ 'POST /api/token/': { status: 200, body: {} } }).fetch,
      }).status('r'),
    ).rejects.toMatchObject({ kind: 'auth', code: 'no_token' });
    await expect(
      new CampayAdapter({
        ...base,
        fetch: replay({
          'POST /api/token/': fixture('campay-token'),
          'POST /api/collect/': { status: 200, body: {} },
        }).fetch,
      }).create(input),
    ).rejects.toMatchObject({ kind: 'ambiguous', code: 'no_reference' });
  });
  it('refunds through withdraw', async () => {
    const r = replay({
      'POST /api/token/': fixture('campay-token'),
      'POST /api/withdraw/': fixture('campay-withdraw'),
    });
    const a = new CampayAdapter({ ...base, fetch: r.fetch });
    expect(
      await a.refund({
        externalRef: 'x',
        amountMinor: 25,
        currency: 'XAF',
        phone: '+237677777777',
        paymentId: input.paymentId,
      }),
    ).toEqual({ externalRef: '26676007-1c31-46d7-9c71-acb031cf0de4', status: 'succeeded' });
    await expect(
      a.refund({ externalRef: 'x', amountMinor: 25, currency: 'XAF', paymentId: 'p' }),
    ).rejects.toBeInstanceOf(ProviderError);
  });
  it('verifies the callback JWT and treats the callback as a hint', async () => {
    const a = new CampayAdapter({ ...base, fetch: refused });
    const signature = await new SignJWT({ reference: 'bcedde9b' })
      .setProtectedHeader({ alg: 'HS256' })
      .sign(new TextEncoder().encode(KEY));
    const q = {
      status: 'SUCCESSFUL',
      reference: 'bcedde9b',
      amount: '25',
      currency: 'XAF',
      operator: 'MTN',
      code: 'CP1',
      operator_reference: '188',
      external_reference: input.paymentId,
      signature,
    };
    const ev = await a.parseWebhook({ headers: {}, query: q, rawBody: '' });
    expect(ev).toEqual({
      eventId: 'bcedde9b:SUCCESSFUL',
      provider: 'campay',
      externalRef: 'bcedde9b',
      paymentId: input.paymentId,
      status: 'succeeded',
      authoritative: false,
      type: 'collect.succeeded',
    });
    const forged = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .sign(new TextEncoder().encode('other-key'));
    await expect(
      a.parseWebhook({ headers: {}, query: { ...q, signature: forged }, rawBody: '' }),
    ).rejects.toMatchObject({ kind: 'invalid_signature' });
    await expect(
      a.parseWebhook({ headers: {}, query: { ...q, signature: undefined }, rawBody: '' }),
    ).rejects.toMatchObject({ kind: 'invalid_signature' });
  });
  it('maps statuses', () => {
    expect(campayStatus('SUCCESSFUL')).toBe('succeeded');
    expect(campayStatus('failed')).toBe('failed');
    expect(campayStatus(undefined)).toBe('pending');
  });
});
