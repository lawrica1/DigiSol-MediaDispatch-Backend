/**
 * Money, messaging, AI and SEO (3.5) through the HTTP API against Postgres with RLS. Every provider runs in sandbox
 * mode: no money moves and nothing is sent. Billing is checked on the DigiSol organisation; Audience & Geo, AI Hub and
 * SEO on the fictional sample workspace "Mboa Foods SARL · sample data".
 */
import { createHmac } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '@md/db';
import {
  applyDeliveryReport,
  expandBroadcast,
  handleInboundSms,
  processPaymentEvent,
  reconcilePayments,
  runCrawl,
  sendSmsMessage,
  type BillingDeps,
  type SmsDeps,
} from '@md/growth';
import { SANDBOX_WEBHOOK, sandboxComplete, type WebhookEvent } from '@md/payments';
import { billingDeps } from '../src/services/billing.js';
import { type Browser, closeHarness, harness, signIn, type Harness } from './helpers.js';

let h: Harness;
let ws: string;
let owner: Browser;
let manager: Browser;
let creator: Browser;
let analyst: Browser;
let tenantId: string;

const key = () => `test-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
const tick = (ms: number) => {
  h.ctx.clock.now = new Date(h.ctx.clock.now.getTime() + ms);
};
const store = () => ({
  get: (k: string) => h.ctx.fakeRedis.get(k),
  set: (k: string, v: string) => h.ctx.fakeRedis.set(k, v),
});
const smsDeps = (): SmsDeps => ({
  db: h.ctx.db,
  sysDb: h.ctx.sysDb,
  providers: h.ctx.growth,
  log: h.ctx.log,
  now: h.ctx.now,
  publicWebUrl: h.ctx.config.PUBLIC_WEB_URL,
  smsWebhookToken: h.ctx.config.SMS_WEBHOOK_TOKEN,
});
const bdeps = (): BillingDeps => billingDeps(h.ctx);

/** what the worker does with a stored payment callback */
async function processStored(provider: string) {
  const rows = await h.ctx.sysDb.$queryRaw<{ id: string; payload: { event: WebhookEvent } }[]>`
    SELECT id, payload FROM webhooks_in WHERE provider = ${provider} AND processed_at IS NULL ORDER BY received_at`;
  const out: string[] = [];
  for (const r of rows) {
    out.push(await processPaymentEvent(bdeps(), r.payload.event));
    await h.ctx.sysDb.$executeRaw`UPDATE webhooks_in SET processed_at = now() WHERE id = ${r.id}::uuid`;
  }
  return out;
}

beforeAll(async () => {
  h = await harness({
    CONNECTORS_MODE: 'sandbox',
    STRIPE_ENABLED: 'true',
    SMS_WEBHOOK_TOKEN: 'sms-callback-token-0123456789',
  } as Record<string, string>);
  ws = h.seed.workspaceIds['client-mboa-foods-sample']!;
  owner = await signIn(h, 'owner@demo.example.com');
  manager = await signIn(h, 'manager@demo.example.com');
  creator = await signIn(h, 'creator@demo.example.com');
  analyst = await signIn(h, 'analyst@demo.example.com');
  for (const b of [owner, manager, creator, analyst]) b.workspaceId = ws;
  const t = await h.ctx.sysDb.workspace.findUniqueOrThrow({ where: { id: ws } });
  tenantId = t.tenantId;
}, 120_000);

afterAll(async () => closeHarness(h));

describe('Billing', () => {
  it('shows plan, usage, balances and packs; only the owner sees billing', async () => {
    const o = await owner.get('/api/billing/overview').expect(200);
    expect(o.body.mode.payments).toBe('sandbox');
    expect(o.body.methods).toEqual(['mtn_momo', 'orange_money', 'card']);
    expect(o.body.balances.ai).toBeGreaterThan(0);
    const packs = await owner.get('/api/billing/packs').expect(200);
    const ai500 = packs.body.find((p: { code: string }) => p.code === 'ai-500');
    expect(ai500.purchasable).toBe(true);
    await manager.get('/api/billing/overview').expect(403);
    await analyst.get('/api/billing/invoices').expect(403);
  });

  it('buys credits with MTN MoMo: idempotent, approved on the phone, credited once, invoice issued', async () => {
    const before = (await owner.get('/api/billing/credits').expect(200)).body.balances.ai;
    const k = key();
    await owner
      .post('/api/billing/checkout', { packCode: 'ai-500', method: 'mtn_momo', phone: '677 12 34 56' })
      .expect(422);
    await owner
      .post('/api/billing/checkout', { packCode: 'ai-500', method: 'orange_money', phone: '677123456' })
      .set('Idempotency-Key', k)
      .expect(422);
    const a = await owner
      .post('/api/billing/checkout', { packCode: 'ai-500', method: 'mtn_momo', phone: '677 12 34 56' })
      .set('Idempotency-Key', k)
      .expect(201);
    const b = await owner
      .post('/api/billing/checkout', { packCode: 'ai-500', method: 'mtn_momo', phone: '677 12 34 56' })
      .set('Idempotency-Key', k)
      .expect(201);
    expect(b.body.id).toBe(a.body.id);
    expect(a.body).toMatchObject({
      provider: 'campay',
      status: 'pending',
      sandbox: true,
      payerPhone: expect.stringMatching(/•/),
    });
    // Still waiting on the phone
    expect((await owner.post(`/api/billing/payments/${a.body.id}/refresh`).expect(200)).body.status).toBe(
      'pending',
    );
    tick(4_000);
    const done = await owner.post(`/api/billing/payments/${a.body.id}/refresh`).expect(200);
    expect(done.body.status).toBe('succeeded');
    expect(done.body.invoiceId).toBeTruthy();
    // A late refresh or a callback changes nothing
    await owner.post(`/api/billing/payments/${a.body.id}/refresh`).expect(200);
    const after = (await owner.get('/api/billing/credits').expect(200)).body;
    expect(after.balances.ai).toBe(before + 500);
    expect(
      after.lines.filter(
        (l: { refType: string; delta: number }) => l.refType === 'payment' && l.delta === 500,
      ).length,
    ).toBeGreaterThanOrEqual(1);
    // Invoice: listed, PDF queued for the worker
    const inv = (await owner.get('/api/billing/invoices').expect(200)).body.find(
      (i: { id: string }) => i.id === done.body.invoiceId,
    );
    expect(inv).toMatchObject({
      status: 'paid',
      sandbox: true,
      number: expect.stringMatching(/^DS-\d{4}-\d{6}$/),
    });
    expect(
      h.ctx.fakeQueues.growth.jobs.some(
        (j) => j.data.task === 'invoice-pdf' && 'invoiceId' in j.data && j.data.invoiceId === inv.id,
      ),
    ).toBe(true);
    const pdf = await owner.get(`/api/billing/invoices/${inv.id}/pdf`).expect(200);
    expect(pdf.body.ready).toBe(false);
  });

  it('a declined push fails without credits; a stale open payment expires in the reconciliation sweep', async () => {
    const declined = await owner
      .post('/api/billing/checkout', { packCode: 'ai-500', method: 'mtn_momo', phone: '677777770' })
      .set('Idempotency-Key', key())
      .expect(201);
    tick(4_000);
    const f = await owner.post(`/api/billing/payments/${declined.body.id}/refresh`).expect(200);
    expect(f.body.status).toBe('failed');
    expect(f.body.invoiceId).toBeNull();
    const open = await owner
      .post('/api/billing/checkout', { packCode: 'sms-1000', method: 'orange_money', phone: '699 12 34 56' })
      .set('Idempotency-Key', key())
      .expect(201);
    expect(open.body.provider).toBe('campay');
    // The sweep leaves payments alone for a minute after their last change, then asks the provider.
    tick(61_000);
    const counts = await reconcilePayments(bdeps());
    expect(counts.checked).toBeGreaterThanOrEqual(1);
    const p = (await owner.get(`/api/billing/payments/${open.body.id}`).expect(200)).body;
    expect(p.status).toBe('succeeded');
  });

  it('accepts a verified Campay callback and refuses a forged one', async () => {
    const pay = await owner
      .post('/api/billing/checkout', { packCode: 'ai-500', method: 'mtn_momo', phone: '670 00 00 11' })
      .set('Idempotency-Key', key())
      .expect(201);
    const ref = pay.body.reference as string;
    tick(4_000);
    const q = new URLSearchParams({
      status: 'SUCCESSFUL',
      reference: ref,
      external_reference: pay.body.id,
      amount: '5000',
      currency: 'XAF',
      operator: 'MTN',
      code: 'CP1',
      signature: 'forged',
    });
    await request(h.app).get(`/api/webhooks/payments/campay?${q}`).expect(401);
    // A real Campay signature is a JWT (HS256) signed with the webhook key
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const head = b64({ alg: 'HS256', typ: 'JWT' });
    const body = b64({ iat: Math.floor(Date.now() / 1000) });
    const sig = createHmac('sha256', SANDBOX_WEBHOOK.campayKey).update(`${head}.${body}`).digest('base64url');
    q.set('signature', `${head}.${body}.${sig}`);
    await request(h.app).get(`/api/webhooks/payments/campay?${q}`).expect(200);
    await request(h.app).get(`/api/webhooks/payments/campay?${q}`).expect(200); // replay: stored once
    const out = await processStored('campay');
    expect(out).toHaveLength(1);
    expect((await owner.get(`/api/billing/payments/${pay.body.id}`).expect(200)).body.status).toBe(
      'succeeded',
    );
  });

  it('settles a Fapshi payment from its sandbox callback after confirming with Fapshi', async () => {
    // Fapshi is the fallback rail: create one directly through its adapter, as the router does when Campay is down.
    const fapshi = h.ctx.growth.adapters.fapshi!;
    const row = await withTenant(h.ctx.db, tenantId, (tx) =>
      tx.payment.create({
        data: {
          tenantId,
          provider: 'fapshi',
          method: 'orange_money',
          status: 'initiated',
          amountMinor: 5000n,
          currency: 'XAF',
          payerPhone: '+237699123456',
          sandbox: true,
          idempotencyKey: `fapshi-test-${Date.now()}`,
          providerData: {
            pack: 'ai-500',
            kind: 'ai',
            credits: 500,
            lines: [{ description: '500 AI credits (ai-500)', quantity: 1, unitMinor: 5000 }],
            taxRate: 0,
          },
        },
      }),
    );
    const created = await fapshi.create({
      paymentId: row.id,
      amountMinor: 5000,
      currency: 'XAF',
      method: 'orange_money',
      phone: '+237699123456',
      description: 'test',
      returnUrl: 'http://localhost:3000/en/billing',
      cancelUrl: 'http://localhost:3000/en/billing',
      idempotencyKey: row.id,
    });
    await withTenant(h.ctx.db, tenantId, (tx) =>
      tx.payment.update({
        where: { id: row.id },
        data: { status: 'pending', externalRef: created.externalRef },
      }),
    );
    await sandboxComplete(store(), created.externalRef, true);
    const payload = JSON.stringify({
      transId: created.externalRef,
      status: 'SUCCESSFUL',
      externalId: row.id,
      amount: 5000,
    });
    await request(h.app)
      .post('/api/webhooks/payments/fapshi')
      .set('content-type', 'application/json')
      .set('x-wh-secret', 'wrong-secret-wrong-secret')
      .send(payload)
      .expect(401);
    await request(h.app)
      .post('/api/webhooks/payments/fapshi')
      .set('content-type', 'application/json')
      .set('x-wh-secret', SANDBOX_WEBHOOK.fapshiSecret)
      .send(payload)
      .expect(200);
    await request(h.app)
      .post('/api/webhooks/payments/fapshi')
      .set('content-type', 'application/json')
      .set('x-wh-secret', SANDBOX_WEBHOOK.fapshiSecret)
      .send(payload)
      .expect(200);
    expect(await processStored('fapshi')).toHaveLength(1);
    const p = (await owner.get(`/api/billing/payments/${row.id}`).expect(200)).body;
    expect(p.status).toBe('succeeded');
    expect(p.invoiceId).toBeTruthy();
  });

  it('pays by card on the sandbox Stripe page; a replayed Stripe webhook credits only once', async () => {
    const before = (await owner.get('/api/billing/credits').expect(200)).body.balances.ai;
    const pay = await owner
      .post('/api/billing/checkout', { packCode: 'ai-500', method: 'card' })
      .set('Idempotency-Key', key())
      .expect(201);
    expect(pay.body).toMatchObject({
      provider: 'stripe',
      status: 'pending',
      checkoutUrl: expect.stringContaining('/billing/sandbox-checkout?provider=stripe'),
    });
    const ref = new URL(pay.body.checkoutUrl).searchParams.get('ref')!;
    const page = await owner.get(`/api/billing/sandbox/${ref}`).expect(200);
    expect(page.body).toMatchObject({ provider: 'stripe', paymentId: pay.body.id, currency: 'USD' });
    // The tester pays; the sandbox returns the signed webhook Stripe would send
    const hook = (await sandboxComplete(store(), ref, true))!.stripeWebhook!;
    const send = () =>
      request(h.app)
        .post('/api/webhooks/payments/stripe')
        .set('content-type', 'application/json')
        .set('stripe-signature', hook.signature)
        .send(hook.body);
    await request(h.app)
      .post('/api/webhooks/payments/stripe')
      .set('content-type', 'application/json')
      .set('stripe-signature', 't=1,v1=00')
      .send(hook.body)
      .expect(401);
    await send().expect(200);
    await send().expect(200);
    expect(await processStored('stripe')).toHaveLength(1);
    // Processing the same event again (a second delivery after a crash) does not credit twice
    const ev = await h.ctx.growth.adapters.stripe!.parseWebhook({
      headers: { 'stripe-signature': hook.signature },
      query: {},
      rawBody: hook.body,
    });
    await processPaymentEvent(bdeps(), ev);
    const p = (await owner.get(`/api/billing/payments/${pay.body.id}`).expect(200)).body;
    expect(p.status).toBe('succeeded');
    expect((await owner.get('/api/billing/credits').expect(200)).body.balances.ai).toBe(before + 500);
  });

  it('declines on the sandbox card page', async () => {
    const pay = await owner
      .post('/api/billing/checkout', { packCode: 'ai-500', method: 'card' })
      .set('Idempotency-Key', key())
      .expect(201);
    const ref = new URL(pay.body.checkoutUrl).searchParams.get('ref')!;
    const out = await owner.post(`/api/billing/sandbox/${ref}`, { pay: false }).expect(200);
    expect(['failed', 'expired']).toContain(out.body.status);
  });

  it('saves mobile money numbers and billing details', async () => {
    const m = await owner
      .post('/api/billing/payment-methods', { label: 'Finance MoMo', phone: '651 23 45 67' })
      .expect(201);
    await owner.post(`/api/billing/payment-methods/${m.body.id}/default`).expect(204);
    const list = (await owner.get('/api/billing/payment-methods').expect(200)).body;
    expect(JSON.stringify(list)).not.toContain('651234567');
    await owner.delete(`/api/billing/payment-methods/${m.body.id}`).expect(204);
    await owner
      .put('/api/billing/profile', {
        legalName: 'DigiSol Group',
        address: 'Bokwaongo, Buea',
        email: 'billing@demo.example.com',
        locale: 'fr',
        lowBalanceAlerts: true,
      })
      .expect(200);
    expect((await owner.get('/api/billing/profile').expect(200)).body.legalName).toBe('DigiSol Group');
  });
});

describe('Audience & Geo, contacts and SMS', () => {
  let listId: string;

  it('manages places and campaign targets', async () => {
    const before = (await manager.get('/api/geo/locations').expect(200)).body.length;
    expect(before).toBeGreaterThanOrEqual(2);
    const g = await manager.post('/api/geo/geocode', { address: 'Rue du Marché, Bamenda' }).expect(200);
    expect(g.body).toMatchObject({ found: true, city: 'Bamenda', region: 'Nord-Ouest' });
    const loc = await manager
      .post('/api/geo/locations', {
        name: 'Bamenda kiosk (sample)',
        kind: 'store',
        address: 'Rue du Marché',
        city: 'Bamenda',
        region: 'Nord-Ouest',
        lat: g.body.lat,
        lng: g.body.lng,
      })
      .expect(201);
    await analyst.post('/api/geo/locations', { name: 'X', kind: 'store', address: 'Y' }).expect(403);
    const camps = (await manager.get('/api/geo/campaign-targets').expect(200)).body;
    await manager
      .put(`/api/geo/campaign-targets/${camps[0].id}`, {
        regions: ['Sud-Ouest'],
        cities: ['Buea', 'Limbe'],
        locationId: loc.body.id,
        radiusKm: 25,
        languages: ['en', 'fr'],
      })
      .expect(204);
    await manager.delete(`/api/geo/locations/${loc.body.id}`).expect(204);
    await analyst.get('/api/geo/heatmap').expect(403); // contact data is not for analysts
    const heat = await manager.get('/api/geo/heatmap').expect(200);
    expect(heat.body.regions).toHaveLength(10);
    expect(
      heat.body.regions.reduce((n: number, r: { contacts: number }) => n + r.contacts, 0),
    ).toBeGreaterThanOrEqual(40);
  });

  it('adds contacts only with consent evidence and masks numbers', async () => {
    const lists = (await manager.get('/api/contacts/lists').expect(200)).body;
    listId = lists.find((l: { name: string }) => l.name.startsWith('Clients fidèles'))!.id;
    await manager.post('/api/contacts', { phone: '12345', locale: 'fr', listId }).expect(422);
    const c = await manager
      .post('/api/contacts', {
        name: 'Test client',
        phone: '+237 670 55 44 33',
        locale: 'fr',
        region: 'Littoral',
        listId,
        smsConsent: { source: 'shop sign-up form', note: 'paper form 12' },
      })
      .expect(201);
    const members = (await manager.get(`/api/contacts/lists/${listId}/members`).expect(200)).body;
    expect(JSON.stringify(members)).not.toContain('670554433');
    await manager.post(`/api/contacts/${c.body.id}/sms-opt-out`).expect(204);
  });

  it('quotes and sends a broadcast to consented contacts only, with the opt-out line and delivery reports', async () => {
    const q = await manager
      .post('/api/sms/quote', {
        listId,
        body: 'Ndolé du vendredi à 1 500 FCFA chez Mboa Foods.',
        locale: 'fr',
      })
      .expect(200);
    // 40 sample contacts: 34 gave consent, 3 of them later revoked it; the test contact above opted out
    expect(q.body.eligible).toBe(31);
    expect(q.body.members).toBe(41);
    expect(q.body.skipped).toBe(10);
    expect(q.body.credits).toBe(31 * q.body.segments);
    await analyst.post('/api/sms/broadcasts', { listId, body: 'x', locale: 'fr' }).expect(403);
    const bc = await manager
      .post('/api/sms/broadcasts', {
        listId,
        body: 'Ndolé du vendredi à 1 500 FCFA chez Mboa Foods.',
        locale: 'fr',
      })
      .expect(201);
    const job = h.ctx.fakeQueues.growth.jobs.find(
      (j) => j.data.task === 'sms-broadcast' && 'broadcastId' in j.data && j.data.broadcastId === bc.body.id,
    );
    expect(job).toBeTruthy();
    // what the worker does, at midday in Douala (UTC+1)
    const today = new Date(h.ctx.clock.now);
    h.ctx.clock.now = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + 1, 11, 0),
    );
    const ids = await expandBroadcast(smsDeps(), tenantId, bc.body.id);
    expect(ids).toHaveLength(31);
    for (const id of ids) await sendSmsMessage(smsDeps(), tenantId, id);
    const got = (await manager.get(`/api/sms/broadcasts/${bc.body.id}`).expect(200)).body;
    type Msg = { status: string; body?: string };
    const sent = got.messages.filter((m: Msg) => m.status !== 'skipped');
    expect(got.messages.length).toBe(41);
    expect(sent.length).toBe(31);
    // Sandbox numbers ending in 0 are unreachable: contacts 10, 20 and 30
    expect(sent.filter((m: Msg) => m.status === 'delivered')).toHaveLength(28);
    expect(sent.filter((m: Msg) => m.status === 'undelivered')).toHaveLength(3);
    expect(got.status).not.toBe('sending');
    const row = await withTenant(h.ctx.db, tenantId, (tx) =>
      tx.smsMessage.findFirst({ where: { broadcastId: bc.body.id, status: { not: 'skipped' } } }),
    );
    expect(row!.body).toMatch(/STOP|ARRET/);
  });

  it('holds marketing SMS during quiet hours (21:00 to 08:00 in Douala) and releases them in the morning', async () => {
    const d = new Date(h.ctx.clock.now);
    h.ctx.clock.now = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 21, 30)); // 22:30 in Douala
    const bc = await manager
      .post('/api/sms/broadcasts', { listId, body: 'Ce soir: ndolé.', locale: 'fr' })
      .expect(201);
    expect(await expandBroadcast(smsDeps(), tenantId, bc.body.id)).toHaveLength(0);
    const held = await withTenant(h.ctx.db, tenantId, (tx) =>
      tx.smsMessage.count({ where: { broadcastId: bc.body.id, status: 'held' } }),
    );
    expect(held).toBe(31);
    h.ctx.clock.now = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 7, 5)); // 08:05
    const { releaseHeld } = await import('@md/growth');
    const due = await releaseHeld(smsDeps());
    expect(due.filter((m) => m.tenantId === tenantId)).toHaveLength(31);
    await manager.post(`/api/sms/broadcasts/${bc.body.id}/cancel`).expect(204);
  });

  it('STOP from a number revokes SMS consent; delivery reports are verified', async () => {
    const r = await handleInboundSms(smsDeps(), {
      provider: 'africastalking',
      from: '+237670000010',
      to: 'DigiSol',
      text: 'STOP',
      providerRef: 'in-1',
    });
    expect(r).toBe('opted_out');
    const q = await manager.post('/api/sms/quote', { listId, body: 'Encore', locale: 'fr' }).expect(200);
    expect(q.body.eligible).toBe(30);
    expect(
      await applyDeliveryReport(smsDeps(), {
        provider: 'twilio',
        providerRef: 'SMnope',
        status: 'delivered',
      }),
    ).toBe('unknown_message');
    // Africa's Talking callbacks need the secret path segment
    await request(h.app)
      .post('/api/webhooks/sms/africastalking/not-the-token-000000000000/inbound')
      .type('form')
      .send({ from: '+237670000106', to: 'DigiSol', text: 'ARRET', id: 'in-2' })
      .expect(404);
    await request(h.app)
      .post(`/api/webhooks/sms/africastalking/${h.ctx.config.SMS_WEBHOOK_TOKEN}/inbound`)
      .type('form')
      .send({ from: '+237670000106', to: 'DigiSol', text: 'ARRET', id: 'in-2' })
      .expect(200);
    const stored = await h.ctx.sysDb.$queryRaw<
      { n: bigint }[]
    >`SELECT count(*) AS n FROM webhooks_in WHERE provider = 'sms_africastalking'`;
    expect(Number(stored[0]!.n)).toBe(1);
    // Twilio callbacks must be signed
    await request(h.app)
      .post('/api/webhooks/sms/twilio/status')
      .type('form')
      .send({ MessageSid: 'SM1', MessageStatus: 'delivered' })
      .expect(401);
  });
});

describe('AI Hub', () => {
  it('writes copy in the brand voice and charges credits; analysts cannot use AI', async () => {
    const before = (await owner.get('/api/billing/credits').expect(200)).body.balances.ai;
    const q = await creator
      .post('/api/ai/quote', { capability: 'copywriter', input: { brief: 'Ndolé Fridays', count: 3 } })
      .expect(200);
    expect(q.body.credits).toBeGreaterThan(0);
    const r = await creator
      .post('/api/ai/copywriter', {
        brief: 'Promote Ndolé Fridays in Buea, 1 500 FCFA a plate',
        platform: 'facebook',
        language: 'en',
        count: 3,
      })
      .expect(200);
    expect(r.body.status).toBe('ok');
    expect(r.body.output.variants).toHaveLength(3);
    expect(r.body.sandbox).toBe(true);
    const after = (await owner.get('/api/billing/credits').expect(200)).body.balances.ai;
    expect(after).toBe(before - q.body.credits);
    await analyst
      .post('/api/ai/copywriter', { brief: 'x', platform: 'facebook', language: 'en', count: 1 })
      .expect(403);
    const t = await creator
      .post('/api/ai/translate', { text: 'Fresh ndolé every Friday.', to: 'fr' })
      .expect(200);
    expect(t.body.output.text).toBeTruthy();
    const hs = await creator
      .post('/api/ai/hashtags', { caption: 'Ndolé Fridays in Buea', platform: 'instagram', language: 'en' })
      .expect(200);
    expect(hs.body.output.hashtags.length).toBeGreaterThan(0);
    const hist = (await creator.get('/api/ai/requests').expect(200)).body;
    expect(hist.length).toBeGreaterThanOrEqual(3);
  });

  it('keeps the Prompt Library and stores an own key sealed', async () => {
    const list = (await creator.get('/api/ai/prompts').expect(200)).body;
    expect(list.length).toBeGreaterThanOrEqual(4);
    const p = await creator
      .post('/api/ai/prompts', {
        title: 'Weekend promo',
        capability: 'copywriter',
        body: 'Write a weekend promo for {product}',
        language: 'en',
        tags: ['promo'],
      })
      .expect(201);
    await creator.post(`/api/ai/prompts/${p.body.id}/use`).expect(204);
    await creator
      .post('/api/ai/prompts', {
        title: 'Shared',
        capability: 'copywriter',
        body: 'x',
        language: 'en',
        shared: true,
      })
      .expect(403);
    await creator.delete(`/api/ai/prompts/${p.body.id}`).expect(204);
    await manager
      .post('/api/ai/keys', { provider: 'claude', key: 'sk-ant-api03-not-a-real-key-0000000000' })
      .expect(403);
    const k = await owner
      .post('/api/ai/keys', { provider: 'claude', key: 'sk-ant-api03-not-a-real-key-0000000000' })
      .expect(201);
    expect(k.body.last4).toBe('0000');
    const row = await h.ctx.sysDb.$queryRaw<
      { s: string }[]
    >`SELECT row_to_json(k)::text AS s FROM ai_provider_keys k WHERE id = ${k.body.id}::uuid`;
    expect(row[0]!.s).not.toContain('not-a-real-key');
    await owner.delete(`/api/ai/keys/${k.body.id}`).expect(204);
  });

  it('queues a voice-over as a render job', async () => {
    const v = await creator
      .post('/api/ai/voice-over', {
        text: 'Ndolé every Friday at Mboa Foods.',
        lang: 'en',
        provider: 'sandbox',
        title: 'Ndolé VO',
      })
      .expect(202);
    expect(h.ctx.fakeQueues.render.jobs.some((j) => j.data.renderJobId === v.body.jobId)).toBe(true);
  });
});

describe('SEO & Discoverability', () => {
  let siteId: string;

  it('refuses private addresses and audits the sample site: every seeded issue, no false positives', async () => {
    await manager
      .post('/api/seo/sites', { url: 'http://127.0.0.1/', brand: 'X', language: 'en' })
      .expect(422);
    await manager
      .post('/api/seo/sites', { url: 'http://169.254.169.254/latest', brand: 'X', language: 'en' })
      .expect(422);
    const sites = (await analyst.get('/api/seo/sites').expect(200)).body;
    siteId = sites[0].id;
    const c = await manager.post(`/api/seo/sites/${siteId}/crawl`).expect(202);
    expect(h.ctx.fakeQueues.growth.jobs.some((j) => j.data.task === 'seo-crawl')).toBe(true);
    await runCrawl(
      {
        db: h.ctx.db,
        sysDb: h.ctx.sysDb,
        providers: h.ctx.growth,
        config: h.ctx.config,
        log: h.ctx.log,
        now: h.ctx.now,
      },
      tenantId,
      c.body.id,
    );
    const crawl = (await analyst.get(`/api/seo/crawls/${c.body.id}`).expect(200)).body;
    expect(crawl.status).toBe('done');
    expect(crawl.groups.reduce((n: number, g: { count: number }) => n + g.count, 0)).toBe(23);
    const tasks = (await analyst.get(`/api/seo/sites/${siteId}/tasks`).expect(200)).body;
    expect(tasks.length).toBeGreaterThan(0);
    await analyst.post(`/api/seo/sites/${siteId}/crawl`).expect(403);
  });

  it('researches and tracks keywords, scores captions, checks local listings and AI visibility', async () => {
    const r = await manager
      .post('/api/seo/keywords/research', {
        siteId,
        keywords: ['ndolé buea', 'restaurant limbe'],
        language: 'fr',
      })
      .expect(200);
    expect(r.body.results).toHaveLength(2);
    const kws = (await analyst.get(`/api/seo/sites/${siteId}/keywords`).expect(200)).body;
    expect(kws.length).toBeGreaterThanOrEqual(8);
    const ranks = (await analyst.get(`/api/seo/sites/${siteId}/rankings`).expect(200)).body;
    expect(ranks.keywords).toHaveLength(6);
    expect(ranks.keywords[0].series.length).toBeGreaterThan(20);
    const s = await analyst
      .post('/api/seo/social/score', {
        caption: 'Ndolé Buea: fresh every Friday. Order now on WhatsApp. #ndolébuea #cameroonfood #buea',
        platform: 'instagram',
        keyword: 'ndolé buea',
        location: 'Buea',
      })
      .expect(200);
    expect(s.body.score).toBeGreaterThanOrEqual(60);
    const local = (
      await analyst
        .post('/api/seo/local', {
          listings: [
            {
              source: 'Google',
              name: 'Mboa Foods Buea (sample)',
              address: 'Molyko, Buea',
              phone: '+237 670 00 00 01',
            },
          ],
        })
        .expect(200)
    ).body;
    expect(local.length).toBeGreaterThanOrEqual(1);
    const v = await creator
      .post('/api/seo/ai-visibility', {
        siteId,
        question: 'Where can I eat good ndolé in Buea?',
        language: 'en',
      })
      .expect(201);
    expect(v.body.answer).toBeTruthy();
    expect(v.body.report.brand).toHaveProperty('position');
    const t = await manager
      .post('/api/seo/tasks', { siteId, title: 'Add opening hours to the contact page', priority: 'medium' })
      .expect(201);
    await manager.patch(`/api/seo/tasks/${t.body.id}`, { status: 'done' }).expect(204);
    const o = await analyst.get(`/api/seo/overview?siteId=${siteId}`).expect(200);
    expect(o.body.score).toBeGreaterThan(0);
    expect(o.body.keywords.tracked).toBe(6);
    const rep = await analyst.get(`/api/seo/sites/${siteId}/report`).expect(200);
    expect(rep.body.month).toMatch(/^\d{4}-\d{2}$/);
  });
});
