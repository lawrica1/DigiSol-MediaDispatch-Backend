import { describe, expect, it } from 'vitest';
import { FapshiAdapter, fapshiStatus } from '../src/index.js';
import { fixture, refused, replay, timedOut } from './replay.js';

const PID = '0195a4c2-7b1e-7000-8000-000000000002';
const base = {
  env: 'sandbox' as const,
  apiUser: 'user',
  apiKey: 'key',
  webhookSecret: 'wh-secret-123',
  directPay: false,
};
const input = {
  paymentId: PID,
  amountMinor: 500,
  currency: 'XAF',
  method: 'orange_money' as const,
  phone: '+237699999999',
  description: 'Invoice DS-2026-000001',
  returnUrl: 'https://app.example/back',
  idempotencyKey: 'k',
};

describe('Fapshi adapter (sandbox replay)', () => {
  it('creates a hosted link with our id as userId and externalId', async () => {
    const r = replay({ 'POST /initiate-pay': fixture('fapshi-initiate') });
    const c = await new FapshiAdapter({ ...base, fetch: r.fetch, now: () => 0 }).create(input);
    expect(c).toMatchObject({
      externalRef: 'Ab12Cd34',
      status: 'pending',
      checkoutUrl: 'https://sandbox.fapshi.com/checkout?transId=Ab12Cd34',
    });
    expect(c.expiresAt?.getTime()).toBe(24 * 3600_000);
    const b = JSON.parse(r.calls[0]!.body);
    expect(b).toMatchObject({
      amount: 500,
      userId: PID,
      externalId: PID,
      redirectUrl: 'https://app.example/back',
    });
    expect(r.calls[0]!.headers).toMatchObject({ apiuser: 'user', apikey: 'key' });
  });
  it('uses direct-pay when enabled, with the local number and medium', async () => {
    const r = replay({ 'POST /direct-pay': fixture('fapshi-direct') });
    const c = await new FapshiAdapter({ ...base, directPay: true, fetch: r.fetch }).create({
      ...input,
      email: 'a@demo.example.com',
    });
    expect(c).toEqual({ externalRef: 'Zx98Wv76', status: 'pending' });
    expect(JSON.parse(r.calls[0]!.body)).toMatchObject({
      phone: '699999999',
      medium: 'orange money',
      email: 'a@demo.example.com',
    });
    await new FapshiAdapter({ ...base, directPay: true, fetch: r.fetch }).create({
      ...input,
      method: 'mtn_momo',
    });
    expect(JSON.parse(r.calls[1]!.body).medium).toBe('mobile money');
  });
  it('refuses amounts under 100 XAF and answers without a reference as ambiguous', async () => {
    await expect(
      new FapshiAdapter({ ...base, fetch: refused }).create({ ...input, amountMinor: 99 }),
    ).rejects.toMatchObject({ code: 'invalid_amount' });
    await expect(
      new FapshiAdapter({
        ...base,
        fetch: replay({ 'POST /initiate-pay': { status: 200, body: { message: 'ok' } } }).fetch,
      }).create(input),
    ).rejects.toMatchObject({ kind: 'ambiguous' });
    await expect(
      new FapshiAdapter({
        ...base,
        directPay: true,
        fetch: replay({ 'POST /direct-pay': { status: 200, body: {} } }).fetch,
      }).create(input),
    ).rejects.toMatchObject({ kind: 'ambiguous' });
    await expect(new FapshiAdapter({ ...base, fetch: timedOut }).create(input)).rejects.toMatchObject({
      kind: 'ambiguous',
    });
    await expect(
      new FapshiAdapter({
        ...base,
        fetch: replay({ 'POST /initiate-pay': { status: 400, body: { message: 'Invalid amount' } } }).fetch,
      }).create(input),
    ).rejects.toMatchObject({ kind: 'rejected' });
  });
  it('polls status within 5 requests a minute per transaction', async () => {
    let t = 0;
    const r = replay({
      'GET /payment-status/Ab12Cd34': [fixture('fapshi-status-created'), fixture('fapshi-status-successful')],
      'GET /payment-status/Other': fixture('fapshi-status-expired'),
    });
    const a = new FapshiAdapter({ ...base, fetch: r.fetch, now: () => t });
    expect((await a.status('Ab12Cd34')).status).toBe('pending');
    const ok = await a.status('Ab12Cd34');
    expect(ok).toMatchObject({
      status: 'succeeded',
      amountMinor: 500,
      operatorRef: '7364534218',
      paymentId: PID,
    });
    await a.status('Ab12Cd34');
    await a.status('Ab12Cd34');
    await a.status('Ab12Cd34');
    await expect(a.status('Ab12Cd34')).rejects.toMatchObject({
      kind: 'throttled',
      code: 'status_rate_limit',
    });
    expect((await a.status('Other')).status).toBe('expired');
    t = 61_000;
    expect((await a.status('Ab12Cd34')).status).toBe('succeeded');
  });
  it('finds a lost create by our id, newest first, ignoring other payments', async () => {
    const r = replay({
      [`GET /transaction/${PID}`]: fixture('fapshi-transactions'),
      'GET /transaction/none': { status: 200, body: [] },
      'GET /transaction/odd': { status: 200, body: { not: 'a list' } },
    });
    const a = new FapshiAdapter({ ...base, fetch: r.fetch });
    expect(await a.findByPaymentId(PID)).toEqual({
      externalRef: 'Ab12Cd34',
      status: 'pending',
      amountMinor: 500,
      currency: 'XAF',
      paymentId: PID,
    });
    expect(await a.findByPaymentId('none')).toBeNull();
    expect(await a.findByPaymentId('odd')).toBeNull();
  });
  it('expires a link', async () => {
    const r = replay({ 'POST /expire-pay': { status: 200, body: { message: 'ok' } } });
    await new FapshiAdapter({ ...base, fetch: r.fetch }).expire('Ab12Cd34');
    expect(JSON.parse(r.calls[0]!.body)).toEqual({ transId: 'Ab12Cd34' });
  });
  it('checks the webhook secret in constant time and returns a hint', async () => {
    const a = new FapshiAdapter({ ...base, fetch: refused });
    const rawBody = JSON.stringify(fixture('fapshi-webhook').body);
    const ev = await a.parseWebhook({ headers: { 'X-WH-Secret': 'wh-secret-123' }, query: {}, rawBody });
    expect(ev).toEqual({
      eventId: 'Ab12Cd34:SUCCESSFUL',
      provider: 'fapshi',
      externalRef: 'Ab12Cd34',
      paymentId: PID,
      status: 'succeeded',
      authoritative: false,
      type: 'payment.succeeded',
    });
    await expect(
      a.parseWebhook({ headers: { 'x-wh-secret': 'wrong' }, query: {}, rawBody }),
    ).rejects.toMatchObject({ kind: 'invalid_signature' });
    await expect(
      a.parseWebhook({ headers: { 'x-wh-secret': ['wh-secret-12X'] }, query: {}, rawBody }),
    ).rejects.toMatchObject({ kind: 'invalid_signature' });
    await expect(a.parseWebhook({ headers: {}, query: {}, rawBody })).rejects.toMatchObject({
      kind: 'invalid_signature',
    });
    await expect(
      a.parseWebhook({ headers: { 'x-wh-secret': 'wh-secret-123' }, query: {}, rawBody: 'not json' }),
    ).rejects.toMatchObject({ code: 'bad_body' });
    await expect(
      a.parseWebhook({ headers: { 'x-wh-secret': 'wh-secret-123' }, query: {}, rawBody: '{}' }),
    ).rejects.toMatchObject({ code: 'bad_body' });
    await expect(
      new FapshiAdapter({ ...base, webhookSecret: '', fetch: refused }).parseWebhook({
        headers: { 'x-wh-secret': '' },
        query: {},
        rawBody,
      }),
    ).rejects.toMatchObject({ kind: 'invalid_signature' });
  });
  it('maps statuses', () => {
    expect(
      ['CREATED', 'PENDING', 'SUCCESSFUL', 'FAILED', 'EXPIRED', undefined].map((s) => fapshiStatus(s)),
    ).toEqual(['pending', 'pending', 'succeeded', 'failed', 'expired', 'pending']);
  });
});
