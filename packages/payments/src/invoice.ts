/**
 * Invoices: numbering, totals and the printable page that the worker turns into a PDF. Numbers are per organisation
 * and never reused: DS-2026-000042. Prices are tax-exclusive; the tax rate and the seller's registration details come
 * from configuration (to be confirmed by DigiSol's accountant before sale).
 */
import { formatMoney, taxOf } from './money.js';

export interface InvoiceLine {
  description: string;
  quantity: number;
  unitMinor: number;
}

export interface Totals {
  subtotalMinor: number;
  taxMinor: number;
  totalMinor: number;
}

export function invoiceNumber(prefix: string, year: number, sequence: number): string {
  if (!/^[A-Z]{2,6}$/.test(prefix)) throw new RangeError('prefix must be 2–6 capital letters');
  return `${prefix}-${year}-${String(sequence).padStart(6, '0')}`;
}

export function totals(lines: InvoiceLine[], taxRatePercent: number): Totals {
  if (!lines.length) throw new RangeError('an invoice needs at least one line');
  let subtotal = 0;
  for (const l of lines) {
    if (!Number.isInteger(l.quantity) || l.quantity < 1 || !Number.isInteger(l.unitMinor) || l.unitMinor < 0)
      throw new RangeError('bad invoice line');
    subtotal += l.quantity * l.unitMinor;
  }
  const tax = taxOf(subtotal, taxRatePercent);
  return { subtotalMinor: subtotal, taxMinor: tax, totalMinor: subtotal + tax };
}

export interface Seller {
  name: string;
  address: string;
  /** tax registration (NIU) and trade register (RCCM); shown only when configured */
  taxId?: string | undefined;
  tradeRegister?: string | undefined;
  email?: string | undefined;
}

export interface InvoiceDoc {
  number: string;
  issuedAt: Date;
  dueAt: Date;
  paidAt?: Date | null | undefined;
  status: string;
  currency: string;
  lines: InvoiceLine[];
  totals: Totals;
  taxRatePercent: number;
  buyer: { name: string; address?: string | undefined; email?: string | undefined };
  seller: Seller;
  payment?: { provider: string; method: string; reference?: string | null | undefined } | undefined;
  /** sample data or sandbox payment: printed on the page so nobody mistakes it for a real invoice */
  watermark?: string | undefined;
  locale: 'en' | 'fr';
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const L = {
  en: {
    invoice: 'Invoice',
    receipt: 'Receipt',
    number: 'Number',
    issued: 'Issued',
    due: 'Due',
    paid: 'Paid',
    billTo: 'Bill to',
    from: 'From',
    item: 'Description',
    qty: 'Qty',
    unit: 'Unit price',
    amount: 'Amount',
    subtotal: 'Subtotal',
    tax: 'Tax',
    total: 'Total',
    method: 'Paid with',
    ref: 'Reference',
    taxId: 'Tax ID (NIU)',
    rccm: 'Trade register (RCCM)',
    status: 'Status',
    thanks: 'Thank you for your business.',
  },
  fr: {
    invoice: 'Facture',
    receipt: 'Reçu',
    number: 'Numéro',
    issued: 'Émise le',
    due: 'Échéance',
    paid: 'Payée le',
    billTo: 'Facturé à',
    from: 'De',
    item: 'Désignation',
    qty: 'Qté',
    unit: 'Prix unitaire',
    amount: 'Montant',
    subtotal: 'Sous-total',
    tax: 'Taxe',
    total: 'Total',
    method: 'Payé par',
    ref: 'Référence',
    taxId: 'NIU',
    rccm: 'RCCM',
    status: 'Statut',
    thanks: 'Merci pour votre confiance.',
  },
} as const;

const METHOD = {
  en: { mtn_momo: 'MTN Mobile Money', orange_money: 'Orange Money', card: 'Card' },
  fr: { mtn_momo: 'MTN Mobile Money', orange_money: 'Orange Money', card: 'Carte' },
} as const;

/** Self-contained A4 page (no external assets), rendered to PDF by the worker's Chromium. */
export function invoiceHtml(d: InvoiceDoc): string {
  const t = L[d.locale];
  const day = (x: Date) =>
    new Intl.DateTimeFormat(d.locale === 'fr' ? 'fr-CM' : 'en-GB', {
      dateStyle: 'medium',
      timeZone: 'Africa/Douala',
    }).format(x);
  const m = (v: number) => esc(formatMoney(v, d.currency, d.locale));
  const paid = d.status === 'paid';
  const rows = d.lines
    .map(
      (l) =>
        `<tr><td>${esc(l.description)}</td><td class="n">${l.quantity}</td><td class="n">${m(l.unitMinor)}</td><td class="n">${m(l.quantity * l.unitMinor)}</td></tr>`,
    )
    .join('');
  const method = d.payment
    ? `${METHOD[d.locale][d.payment.method as keyof (typeof METHOD)['en']] ?? esc(d.payment.method)} · ${esc(d.payment.provider)}`
    : '';
  return `<!DOCTYPE html><html lang="${d.locale}"><head><meta charset="utf-8"><title>${esc(paid ? t.receipt : t.invoice)} ${esc(d.number)}</title>
<style>
@page{size:A4;margin:18mm}*{box-sizing:border-box}body{font-family:Poppins,Arial,sans-serif;color:#1f2933;font-size:10.5pt;margin:0}
h1{color:#0b2545;font-size:20pt;margin:0 0 4pt}.top{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2pt solid #0b2545;padding-bottom:10pt}
.meta td{padding:1pt 8pt 1pt 0}.parties{display:flex;gap:24pt;margin:14pt 0}.parties div{flex:1}.lbl{color:#5f6873;font-size:8.5pt;text-transform:uppercase;letter-spacing:.04em}
table.items{width:100%;border-collapse:collapse;margin-top:8pt}table.items th{background:#0b2545;color:#fff;text-align:left;padding:5pt 6pt;font-weight:600}
table.items td{padding:5pt 6pt;border-bottom:.5pt solid #d6dbe1}.n{text-align:right;white-space:nowrap}.sum{margin-left:auto;width:45%;margin-top:8pt}
.sum td{padding:3pt 6pt}.sum tr.total td{font-weight:700;border-top:1pt solid #0b2545;font-size:12pt}.stamp{display:inline-block;border:1.5pt solid #276b43;color:#276b43;padding:2pt 8pt;font-weight:700;margin-top:6pt}
.wm{position:fixed;top:40%;left:0;right:0;text-align:center;font-size:42pt;color:rgba(138,85,8,.14);transform:rotate(-24deg);font-weight:700}
footer{margin-top:24pt;color:#5f6873;font-size:8.5pt}
</style></head><body>
${d.watermark ? `<div class="wm" aria-hidden="true">${esc(d.watermark)}</div>` : ''}
<div class="top"><div><h1>${esc(paid ? t.receipt : t.invoice)}</h1><div>${esc(d.seller.name)}</div></div>
<table class="meta"><tr><td class="lbl">${t.number}</td><td>${esc(d.number)}</td></tr><tr><td class="lbl">${t.issued}</td><td>${day(d.issuedAt)}</td></tr>
${paid && d.paidAt ? `<tr><td class="lbl">${t.paid}</td><td>${day(d.paidAt)}</td></tr>` : `<tr><td class="lbl">${t.due}</td><td>${day(d.dueAt)}</td></tr>`}</table></div>
<div class="parties"><div><div class="lbl">${t.from}</div><strong>${esc(d.seller.name)}</strong><br>${esc(d.seller.address)}${d.seller.email ? `<br>${esc(d.seller.email)}` : ''}
${d.seller.taxId ? `<br>${t.taxId}: ${esc(d.seller.taxId)}` : ''}${d.seller.tradeRegister ? `<br>${t.rccm}: ${esc(d.seller.tradeRegister)}` : ''}</div>
<div><div class="lbl">${t.billTo}</div><strong>${esc(d.buyer.name)}</strong>${d.buyer.address ? `<br>${esc(d.buyer.address)}` : ''}${d.buyer.email ? `<br>${esc(d.buyer.email)}` : ''}</div></div>
<table class="items"><thead><tr><th>${t.item}</th><th class="n">${t.qty}</th><th class="n">${t.unit}</th><th class="n">${t.amount}</th></tr></thead><tbody>${rows}</tbody></table>
<table class="sum"><tr><td>${t.subtotal}</td><td class="n">${m(d.totals.subtotalMinor)}</td></tr><tr><td>${t.tax} (${d.taxRatePercent.toLocaleString(d.locale)} %)</td><td class="n">${m(d.totals.taxMinor)}</td></tr>
<tr class="total"><td>${t.total}</td><td class="n">${m(d.totals.totalMinor)}</td></tr></table>
${paid && d.payment ? `<div class="stamp">${esc(t.paid.toUpperCase())}</div><p>${t.method}: ${method}${d.payment.reference ? ` · ${t.ref} ${esc(d.payment.reference)}` : ''}</p>` : ''}
<footer>${t.thanks}</footer></body></html>`;
}
