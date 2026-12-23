/**
 * Money, messaging and SEO jobs (3.5): invoice PDFs, SMS broadcasts and single sends, site crawls and rank checks,
 * plus the schedulers (payment reconciliation, quiet-hours release, daily rank checks). The domain logic lives in
 * @md/growth so the API and the worker share it; this file wires it to queues, storage and Chromium.
 */
import type { Queue } from 'bullmq';
import { withTenant, type Db } from '@md/db';
import {
  expandBroadcast,
  checkRanks,
  processPaymentEvent,
  reconcilePayments,
  releaseHeld,
  runCrawl,
  sendSmsMessage,
  sitesDueForRanks,
  applyDeliveryReport,
  handleInboundSms,
  type BillingDeps,
  type GrowthConfig,
  type Log,
  type Providers,
  type SeoDeps,
  type SmsDeps,
} from '@md/growth';
import { invoiceHtml, type InvoiceLine, type Seller, type WebhookEvent } from '@md/payments';
import type { DeliveryReport, InboundSms } from '@md/sms';
import type { GrowthPayload } from '@md/publishing';

export interface GrowthDeps {
  db: Db;
  sysDb: Db;
  providers: Providers;
  config: GrowthConfig;
  log: Log;
  now: () => Date;
  publicWebUrl: string;
  growthQueue: Pick<Queue<GrowthPayload>, 'add' | 'addBulk'>;
  storage: { put(key: string, body: Buffer, contentType: string): Promise<void> };
  pdf: (html: string) => Promise<Buffer>;
  /** outbound webhooks (payment.settled, invoice.issued) */
  events?: (
    tenantId: string,
    type: 'payment.settled' | 'invoice.issued',
    data: Record<string, unknown>,
  ) => Promise<void>;
}

export const billingDeps = (d: GrowthDeps): BillingDeps => ({
  db: d.db,
  sysDb: d.sysDb,
  providers: d.providers,
  config: d.config,
  log: d.log,
  now: d.now,
  onSettled: async (e) => {
    if (e.status === 'succeeded')
      await d.events?.(e.tenantId, 'payment.settled', { paymentId: e.paymentId, invoiceId: e.invoiceId });
    if (e.status === 'succeeded' && e.invoiceId)
      await d.events?.(e.tenantId, 'invoice.issued', { invoiceId: e.invoiceId });
    if (e.invoiceId)
      await d.growthQueue.add(
        'invoice-pdf',
        { task: 'invoice-pdf', tenantId: e.tenantId, invoiceId: e.invoiceId },
        { jobId: `inv-${e.invoiceId}` },
      );
  },
});
const smsDeps = (d: GrowthDeps): SmsDeps => ({
  db: d.db,
  sysDb: d.sysDb,
  providers: d.providers,
  log: d.log,
  now: d.now,
  publicWebUrl: d.publicWebUrl,
  smsWebhookToken: d.config.SMS_WEBHOOK_TOKEN,
});
const seoDeps = (d: GrowthDeps): SeoDeps => ({
  db: d.db,
  sysDb: d.sysDb,
  providers: d.providers,
  config: d.config,
  log: d.log,
  now: d.now,
});

const WATERMARK = {
  en: 'SANDBOX: test payment, no money moved. Not a tax invoice.',
  fr: 'BAC À SABLE : paiement de test, aucun argent n’a circulé. Ce n’est pas une facture fiscale.',
} as const;

/** Renders an invoice (or receipt) to PDF and stores it; the Invoices tab then offers the download. */
export async function renderInvoicePdf(d: GrowthDeps, tenantId: string, invoiceId: string): Promise<string> {
  const found = await withTenant(d.db, tenantId, async (tx) => {
    const inv = await tx.invoice.findFirst({ where: { id: invoiceId, tenantId } });
    if (!inv) return null;
    const pay = await tx.payment.findFirst({
      where: { invoiceId, tenantId },
      orderBy: { createdAt: 'desc' },
    });
    return { inv, pay };
  });
  if (!found) return 'missing';
  const { inv, pay } = found;
  if (inv.pdfKey) return 'exists';
  const locale = inv.locale === 'fr' ? 'fr' : 'en';
  // Snapshots taken when the invoice was issued; empty values stay off the page (nothing is invented).
  const val = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
  const buyer = (inv.buyer ?? {}) as Record<string, unknown>;
  const sel = (inv.seller ?? {}) as Record<string, unknown>;
  const seller: Seller = {
    name: val(sel.name) ?? d.config.BILLING_SELLER_NAME,
    address: val(sel.address) ?? d.config.BILLING_SELLER_ADDRESS,
    taxId: val(sel.taxId),
    tradeRegister: val(sel.tradeRegister),
    email: val(sel.email),
  };
  const html = invoiceHtml({
    number: inv.number,
    issuedAt: inv.createdAt,
    dueAt: inv.dueAt,
    paidAt: inv.paidAt,
    status: inv.status,
    currency: inv.currency,
    lines: inv.lines as unknown as InvoiceLine[],
    totals: {
      subtotalMinor: Number(inv.subtotalMinor),
      taxMinor: Number(inv.taxMinor),
      totalMinor: Number(inv.totalMinor),
    },
    taxRatePercent: Number(inv.taxRate),
    buyer: { name: val(buyer.name) ?? '', address: val(buyer.address), email: val(buyer.email) },
    seller,
    payment: pay ? { provider: pay.provider, method: pay.method, reference: pay.externalRef } : undefined,
    watermark: inv.sandbox ? WATERMARK[locale] : undefined,
    locale,
  });
  const pdf = await d.pdf(html);
  const key = `invoices/${tenantId}/${inv.number}.pdf`;
  await d.storage.put(key, pdf, 'application/pdf');
  await withTenant(d.db, tenantId, (tx) =>
    tx.invoice.updateMany({ where: { id: invoiceId, tenantId }, data: { pdfKey: key } }),
  );
  return 'stored';
}

export async function runGrowthJob(d: GrowthDeps, p: GrowthPayload): Promise<unknown> {
  switch (p.task) {
    case 'invoice-pdf':
      return renderInvoicePdf(d, p.tenantId, p.invoiceId);
    case 'sms-broadcast': {
      const ids = await expandBroadcast(smsDeps(d), p.tenantId, p.broadcastId);
      if (ids.length)
        await d.growthQueue.addBulk(
          ids.map((messageId) => ({
            name: 'sms-send',
            data: { task: 'sms-send' as const, tenantId: p.tenantId, messageId },
            opts: { jobId: `sms-${messageId}` },
          })),
        );
      return { queued: ids.length };
    }
    case 'sms-send':
      return sendSmsMessage(smsDeps(d), p.tenantId, p.messageId);
    case 'seo-crawl':
      return runCrawl(seoDeps(d), p.tenantId, p.crawlId);
    case 'seo-ranks':
      return checkRanks(seoDeps(d), p.tenantId, p.siteId);
  }
}

/** Every 2 minutes: confirm unfinished payments with the provider (Fapshi does not retry its webhook). */
export const paymentReconcile = (d: GrowthDeps) => reconcilePayments(billingDeps(d));

/** Every 5 minutes: messages held for quiet hours whose window has ended go out. */
export async function smsRelease(d: GrowthDeps): Promise<number> {
  const due = await releaseHeld(d);
  if (due.length)
    await d.growthQueue.addBulk(
      due.map((m) => ({
        name: 'sms-send',
        data: { task: 'sms-send' as const, tenantId: m.tenantId, messageId: m.messageId },
        opts: { jobId: `sms-${m.messageId}-r` },
      })),
    );
  return due.length;
}

/** Daily: one rank check per site that has tracked keywords not yet checked today. */
export async function seoSchedule(d: GrowthDeps): Promise<number> {
  const day = d.now().toISOString().slice(0, 10);
  const due = await sitesDueForRanks(d.sysDb, d.now());
  if (due.length)
    await d.growthQueue.addBulk(
      due.map((s) => ({
        name: 'seo-ranks',
        data: { task: 'seo-ranks' as const, tenantId: s.tenantId, siteId: s.siteId },
        opts: { jobId: `ranks-${s.siteId}-${day}` },
      })),
    );
  return due.length;
}

/** Hooks for processWebhook: stored payment callbacks and SMS reports are acted on here. */
export function webhookHooks(d: GrowthDeps) {
  return {
    payment: (ev: WebhookEvent) => processPaymentEvent(billingDeps(d), ev),
    sms: (kind: string, item: unknown) =>
      kind === 'inbound'
        ? handleInboundSms(d, item as InboundSms)
        : applyDeliveryReport(d, item as DeliveryReport),
  };
}
