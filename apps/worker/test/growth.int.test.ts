/**
 * 3.5 worker jobs against Postgres (RLS): invoice PDFs, stored payment callbacks and SMS replies handled by
 * processWebhook, the quiet-hours release and the daily rank-check scheduler. Providers run in sandbox mode; storage
 * and PDF rendering are in-memory fakes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, withTenant, type Db } from '@md/db';
import { createTestDatabase, type TestDatabase } from '@md/db/testing';
import { seed, type SeedResult } from '@md/db/seed';
import { buildProviders, parseGrowthConfig } from '@md/growth';
import { memoryStore } from '@md/payments';
import type { GrowthPayload } from '@md/publishing';
import { processWebhook } from '../src/webhooks.js';
import {
  renderInvoicePdf,
  runGrowthJob,
  seoSchedule,
  smsRelease,
  webhookHooks,
  type GrowthDeps,
} from '../src/growth.js';

const silent = { info() {}, warn() {}, error() {} };
let tdb: TestDatabase;
let db: Db;
let sysDb: Db;
let s: SeedResult;
let d: GrowthDeps;
let tenantId: string;
let sampleWs: string;
let clock = new Date();
const files = new Map<string, { body: Buffer; type: string }>();
const html: string[] = [];
const queued: { name: string; data: GrowthPayload; opts?: { jobId?: string } }[] = [];

async function storeWebhook(provider: string, eventId: string, payload: object): Promise<string> {
  const row = await sysDb.webhookIn.create({ data: { provider, eventId, signatureValid: true, payload } });
  return row.id;
}

beforeAll(async () => {
  tdb = await createTestDatabase();
  sysDb = createDb({ url: tdb.systemUrl });
  s = await seed(sysDb, { SEED_PASSWORD: 'Seeded-Demo-Pass-2026' });
  db = createDb({ url: tdb.appUrl });
  sampleWs = s.workspaceIds['client-mboa-foods-sample']!;
  tenantId = (await sysDb.workspace.findUniqueOrThrow({ where: { id: sampleWs } })).tenantId;
  const config = parseGrowthConfig({ NODE_ENV: 'test', BILLING_SELLER_NAME: 'DigiSol Group' });
  const providers = buildProviders(config, {
    store: memoryStore(),
    checkoutBase: 'https://app.example.test/en/billing/sandbox-checkout',
    now: () => clock.getTime(),
  });
  const add = async (name: string, data: GrowthPayload, opts?: { jobId?: string }) =>
    void queued.push({ name, data, ...(opts ? { opts } : {}) });
  d = {
    db,
    sysDb,
    providers,
    config,
    log: silent,
    now: () => clock,
    publicWebUrl: 'https://app.example.test',
    growthQueue: {
      add: add as never,
      addBulk: (async (jobs: { name: string; data: GrowthPayload; opts?: { jobId?: string } }[]) => {
        for (const j of jobs) await add(j.name, j.data, j.opts);
        return [];
      }) as never,
    },
    storage: { put: async (k, body, type) => void files.set(k, { body, type }) },
    pdf: async (h) => {
      html.push(h);
      return Buffer.from(`%PDF-1.7\n${h.length}`);
    },
  };
}, 180_000);

afterAll(async () => {
  await db?.$disconnect();
  await sysDb?.$disconnect();
  await tdb?.drop();
});

describe('invoice PDFs', () => {
  it('renders a sandbox invoice once, marked as a test payment, with no invented tax numbers', async () => {
    const inv = await withTenant(db, tenantId, (tx) =>
      tx.invoice.findFirstOrThrow({ where: { tenantId, sandbox: true } }),
    );
    expect(await renderInvoicePdf(d, tenantId, inv.id)).toBe('stored');
    const key = `invoices/${tenantId}/${inv.number}.pdf`;
    expect(files.get(key)?.type).toBe('application/pdf');
    const page = html.at(-1)!;
    expect(page).toContain(inv.number);
    expect(page).toContain('DigiSol Group');
    expect(page).toMatch(/SANDBOX|BAC À SABLE/);
    expect(page).not.toMatch(/NIU|RCCM/);
    const after = await withTenant(db, tenantId, (tx) =>
      tx.invoice.findUniqueOrThrow({ where: { id: inv.id } }),
    );
    expect(after.pdfKey).toBe(key);
    expect(await renderInvoicePdf(d, tenantId, inv.id)).toBe('exists');
    expect(
      await runGrowthJob(d, {
        task: 'invoice-pdf',
        tenantId,
        invoiceId: '00000000-0000-7000-8000-000000000000',
      }),
    ).toBe('missing');
  });
});

describe('stored callbacks', () => {
  it('settles a Campay payment from its callback after confirming with Campay, then queues the invoice PDF', async () => {
    const pay = await withTenant(db, tenantId, (tx) =>
      tx.payment.create({
        data: {
          tenantId,
          provider: 'campay',
          method: 'mtn_momo',
          status: 'initiated',
          amountMinor: 5000n,
          currency: 'XAF',
          payerPhone: '+237677123456',
          sandbox: true,
          idempotencyKey: 'worker-test-campay-0001',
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
    const out = await d.providers.adapters.campay!.create({
      paymentId: pay.id,
      amountMinor: 5000,
      currency: 'XAF',
      method: 'mtn_momo',
      phone: '+237677123456',
      description: 'test',
      returnUrl: 'https://app.example.test',
      cancelUrl: 'https://app.example.test',
      idempotencyKey: pay.id,
    });
    await withTenant(db, tenantId, (tx) =>
      tx.payment.update({
        where: { id: pay.id },
        data: {
          status: 'pending',
          externalRef: out.externalRef,
          expiresAt: new Date(clock.getTime() + 600_000),
        },
      }),
    );
    clock = new Date(clock.getTime() + 4_000); // the payer approves on the phone
    const id = await storeWebhook('campay', `${out.externalRef}:SUCCESSFUL`, {
      event: {
        eventId: `${out.externalRef}:SUCCESSFUL`,
        provider: 'campay',
        externalRef: out.externalRef,
        paymentId: pay.id,
        status: 'succeeded',
        authoritative: false,
        type: 'payment.succeeded',
      },
    });
    const action = await processWebhook({ sysDb, db, growth: webhookHooks(d) }, id);
    expect(action).toMatch(/^payment_/);
    const p = await withTenant(db, tenantId, (tx) => tx.payment.findUniqueOrThrow({ where: { id: pay.id } }));
    expect(p.status).toBe('succeeded');
    expect(p.invoiceId).toBeTruthy();
    expect(queued.some((q) => q.data.task === 'invoice-pdf' && q.opts?.jobId === `inv-${p.invoiceId}`)).toBe(
      true,
    );
    // processed once
    expect(await processWebhook({ sysDb, db, growth: webhookHooks(d) }, id)).toBe('skipped');
  });

  it('an SMS reply STOP revokes consent; ARRET too; other words change nothing', async () => {
    const phone = '+237670000007';
    const granted = () =>
      withTenant(db, tenantId, (tx) =>
        tx.consent.count({ where: { channel: 'sms', status: 'granted', contact: { phoneE164: phone } } }),
      );
    expect(await granted()).toBe(1);
    const hello = await storeWebhook('sms_africastalking', 'inbound:in-hello:', {
      kind: 'inbound',
      item: {
        provider: 'africastalking',
        from: phone,
        to: 'DigiSol',
        text: 'Merci!',
        providerRef: 'in-hello',
      },
    });
    expect(await processWebhook({ sysDb, db, growth: webhookHooks(d) }, hello)).toBe('sms_ignored');
    expect(await granted()).toBe(1);
    const stop = await storeWebhook('sms_africastalking', 'inbound:in-stop:', {
      kind: 'inbound',
      item: {
        provider: 'africastalking',
        from: phone,
        to: 'DigiSol',
        text: ' arrêt ',
        providerRef: 'in-stop',
      },
    });
    expect(await processWebhook({ sysDb, db, growth: webhookHooks(d) }, stop)).toBe('sms_opted_out');
    expect(await granted()).toBe(0);
    const unknown = await storeWebhook('sms_twilio', 'status:SMnone:delivered', {
      kind: 'status',
      item: { provider: 'twilio', providerRef: 'SMnone', status: 'delivered' },
    });
    expect(await processWebhook({ sysDb, db, growth: webhookHooks(d) }, unknown)).toBe('sms_unknown_message');
  });
});

describe('schedulers', () => {
  it('releases held messages after quiet hours and schedules daily rank checks once per site', async () => {
    const bc = await withTenant(db, tenantId, (tx) =>
      tx.smsBroadcast.findFirstOrThrow({ where: { tenantId } }),
    );
    const contact = await withTenant(db, tenantId, (tx) =>
      tx.contact.findFirstOrThrow({ where: { tenantId, phoneE164: '+237670000008' } }),
    );
    await withTenant(db, tenantId, (tx) =>
      tx.smsMessage.create({
        data: {
          tenantId,
          workspaceId: sampleWs,
          broadcastId: bc.id,
          contactId: contact.id,
          toE164: contact.phoneE164!,
          body: 'Held (sample)',
          kind: 'marketing',
          status: 'held',
          scheduledFor: new Date(clock.getTime() - 60_000),
          segments: 1,
        },
      }),
    );
    queued.length = 0;
    expect(await smsRelease(d)).toBe(1);
    expect(queued[0]!.data.task).toBe('sms-send');
    queued.length = 0;
    clock = new Date(clock.getTime() + 2 * 86_400_000); // two days on: today's ranks are not checked yet
    const n = await seoSchedule(d);
    expect(n).toBeGreaterThanOrEqual(1);
    const job = queued.find((q) => q.data.task === 'seo-ranks')!;
    expect(job.opts?.jobId).toMatch(/^ranks-.+-\d{4}-\d{2}-\d{2}$/);
    const checked = await runGrowthJob(d, job.data);
    expect(checked).toBe(6);
    queued.length = 0;
    expect(await seoSchedule(d)).toBe(0);
  });
});
