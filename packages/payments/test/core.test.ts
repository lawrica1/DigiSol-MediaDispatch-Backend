import { describe, expect, it } from 'vitest';
import {
  applyDelta,
  decimals,
  formatMoney,
  InsufficientCreditsError,
  invoiceHtml,
  invoiceNumber,
  isFinal,
  isLow,
  isOpen,
  maskPhone,
  mismatch,
  normaliseCmPhone,
  operatorOf,
  PaymentStateError,
  reconcileAction,
  shouldExpire,
  taxOf,
  totals,
  transition,
  tryTransition,
  usageSummary,
  validMobileAmount,
  STATUSES,
  type Status,
} from '../src/index.js';

describe('state machine', () => {
  const allowed: [Status, Status][] = [
    ['initiated', 'pending'],
    ['initiated', 'succeeded'],
    ['initiated', 'failed'],
    ['initiated', 'expired'],
    ['pending', 'succeeded'],
    ['pending', 'failed'],
    ['pending', 'expired'],
    ['succeeded', 'refunded'],
    ['expired', 'succeeded'],
  ];
  it('allows exactly the documented moves', () => {
    for (const from of STATUSES)
      for (const to of STATUSES) {
        if (from === to) continue;
        const ok = allowed.some(([a, b]) => a === from && b === to);
        if (ok) expect(transition(from, to).changed).toBe(true);
        else expect(() => transition(from, to)).toThrow(PaymentStateError);
      }
  });
  it('treats a repeated status as a no-op and flags late success', () => {
    expect(transition('pending', 'pending')).toEqual({
      from: 'pending',
      to: 'pending',
      changed: false,
      late: false,
    });
    expect(transition('expired', 'succeeded').late).toBe(true);
    expect(tryTransition('failed', 'succeeded')).toBeNull();
    expect(tryTransition('pending', 'failed')?.changed).toBe(true);
    expect(isFinal('succeeded') && isFinal('failed') && !isFinal('pending')).toBe(true);
    expect(isOpen('initiated') && isOpen('pending') && !isOpen('expired')).toBe(true);
  });
});

describe('money', () => {
  it('knows zero-decimal currencies and rounds tax half-up', () => {
    expect(decimals('XAF')).toBe(0);
    expect(decimals('eur')).toBe(2);
    expect(taxOf(10_000, 19.25)).toBe(1925);
    expect(taxOf(1, 19.25)).toBe(0);
    expect(taxOf(3, 19.25)).toBe(1);
    expect(taxOf(5000, 0)).toBe(0);
    expect(formatMoney(15000, 'XAF', 'en')).toMatch(/15,000/);
    expect(formatMoney(15000, 'XAF', 'fr')).toMatch(/15\s?000/);
    expect(formatMoney(1999, 'EUR')).toMatch(/19\.99/);
  });
  it('validates mobile amounts and Cameroon numbers', () => {
    expect(validMobileAmount(100, 'XAF')).toBe(true);
    expect(validMobileAmount(99, 'XAF')).toBe(false);
    expect(validMobileAmount(150.5, 'XAF')).toBe(false);
    expect(validMobileAmount(500, 'EUR')).toBe(false);
    expect(normaliseCmPhone('677 77 77 77')).toBe('+237677777777');
    expect(normaliseCmPhone('00237699999999')).toBe('+237699999999');
    expect(normaliseCmPhone('+237 2 33 44 55 66')).toBeNull();
    expect(operatorOf('+237677777777')).toBe('mtn_momo');
    expect(operatorOf('+237651000000')).toBe('mtn_momo');
    expect(operatorOf('+237699999999')).toBe('orange_money');
    expect(operatorOf('+237656000000')).toBe('orange_money');
    expect(operatorOf('+237620000000')).toBeNull();
    expect(maskPhone('+237677123456')).toBe('+23767••••456');
  });
});

describe('credits', () => {
  it('appends lines and refuses to go below zero', () => {
    expect(applyDelta('ai', 10, -4, 'use:copywriter')).toEqual({
      kind: 'ai',
      delta: -4,
      balanceAfter: 6,
      reason: 'use:copywriter',
    });
    expect(() => applyDelta('sms', 3, -4, 'use')).toThrow(InsufficientCreditsError);
    expect(() => applyDelta('sms', 3, 0, 'use')).toThrow(RangeError);
    expect(() => applyDelta('sms', 3, 1.5, 'use')).toThrow(RangeError);
  });
  it('summarises a ledger and spots a low balance', () => {
    const s = usageSummary([
      { delta: 1000, reason: 'plan:pro' },
      { delta: 500, reason: 'purchase:inv-1' },
      { delta: -300, reason: 'use:copywriter' },
      { delta: 20, reason: 'refund:ai-failed' },
    ]);
    expect(s).toEqual({ granted: 1000, bought: 500, used: 300, refunded: 20, balance: 1220 });
    expect(isLow(100, 1000)).toBe(true);
    expect(isLow(101, 1000)).toBe(false);
    expect(isLow(0, 0)).toBe(false);
  });
});

describe('reconciliation', () => {
  const t0 = new Date('2026-12-12T12:00:00Z');
  const at = (min: number) => new Date(t0.getTime() + min * 60_000);
  const p = (o: Partial<Parameters<typeof reconcileAction>[0]> = {}) => ({
    id: 'p',
    provider: 'campay' as const,
    status: 'pending' as const,
    externalRef: 'ref',
    createdAt: t0,
    updatedAt: t0,
    expiresAt: null,
    ...o,
  });
  it('waits for callbacks, then checks, and expires stale ones', () => {
    expect(reconcileAction(p(), at(0.5))).toBe('wait');
    expect(reconcileAction(p(), at(2))).toBe('check');
    expect(reconcileAction(p({ status: 'succeeded' }), at(30))).toBe('wait');
    expect(reconcileAction(p(), at(12))).toBe('check');
    expect(shouldExpire(p(), 'pending', at(12))).toBe(true);
    expect(shouldExpire(p(), 'pending', at(5))).toBe(false);
    expect(shouldExpire(p(), 'succeeded', at(60))).toBe(false);
  });
  it('looks Fapshi payments up by our id when the create answer was lost', () => {
    expect(reconcileAction(p({ provider: 'fapshi', externalRef: null }), at(0.5))).toBe('wait');
    expect(reconcileAction(p({ provider: 'fapshi', externalRef: null }), at(2))).toBe('lookup');
    expect(reconcileAction(p({ provider: 'fapshi', externalRef: null }), at(15))).toBe('lookup');
    expect(reconcileAction(p({ externalRef: null }), at(5))).toBe('wait');
    expect(reconcileAction(p({ externalRef: null }), at(15))).toBe('expire');
    expect(reconcileAction(p({ expiresAt: at(24 * 60), updatedAt: at(1) }), at(1.5))).toBe('wait');
  });
  it('flags amount or currency mismatches', () => {
    expect(mismatch({ amountMinor: 500, currency: 'XAF' }, { amountMinor: 500, currency: 'xaf' })).toBeNull();
    expect(mismatch({ amountMinor: 500, currency: 'XAF' }, { amountMinor: 50 })).toBe('amount_mismatch');
    expect(mismatch({ amountMinor: 500, currency: 'XAF' }, { currency: 'EUR' })).toBe('currency_mismatch');
    expect(mismatch({ amountMinor: 500, currency: 'XAF' }, {})).toBeNull();
  });
});

describe('invoices', () => {
  it('numbers and totals', () => {
    expect(invoiceNumber('DS', 2026, 42)).toBe('DS-2026-000042');
    expect(() => invoiceNumber('ds', 2026, 1)).toThrow(RangeError);
    expect(totals([{ description: 'AI credits 1,000', quantity: 2, unitMinor: 5000 }], 19.25)).toEqual({
      subtotalMinor: 10000,
      taxMinor: 1925,
      totalMinor: 11925,
    });
    expect(() => totals([], 19.25)).toThrow(RangeError);
    expect(() => totals([{ description: 'x', quantity: 0, unitMinor: 1 }], 0)).toThrow(RangeError);
  });
  it('renders a bilingual, escaped page with the paid stamp and watermark', () => {
    const doc = {
      number: 'DS-2026-000001',
      issuedAt: new Date('2026-12-01T10:00:00Z'),
      dueAt: new Date('2026-12-15T10:00:00Z'),
      paidAt: new Date('2026-12-02T10:00:00Z'),
      status: 'paid',
      currency: 'XAF',
      lines: [{ description: 'Credits <script>', quantity: 1, unitMinor: 5000 }],
      totals: { subtotalMinor: 5000, taxMinor: 963, totalMinor: 5963 },
      taxRatePercent: 19.25,
      buyer: { name: 'Mboa Foods SARL · sample data', email: 'billing@demo.example.com' },
      seller: { name: 'DigiSol Group', address: 'Bokwaongo, Buea, Cameroon', taxId: 'M0000000000X' },
      payment: { provider: 'campay', method: 'mtn_momo', reference: 'abc' },
      watermark: 'SANDBOX',
      locale: 'fr' as const,
    };
    const html = invoiceHtml(doc);
    expect(html).toContain('Reçu');
    expect(html).toContain('Credits &lt;script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).toContain('NIU: M0000000000X');
    expect(html).toContain('SANDBOX');
    expect(html).toContain('MTN Mobile Money');
    const en = invoiceHtml({
      ...doc,
      status: 'open',
      paidAt: null,
      watermark: undefined,
      payment: undefined,
      locale: 'en',
      seller: { name: 'DigiSol Group', address: 'Buea' },
    });
    expect(en).toContain('Invoice');
    expect(en).toContain('Due');
    expect(en).not.toContain('NIU');
    expect(en).not.toContain('class="wm"');
  });
});
