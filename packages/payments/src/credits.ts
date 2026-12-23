/** Credit ledger rules shared by AI, SMS, WhatsApp, X API, SEO data and video. The ledger is append-only. */
import { InsufficientCreditsError } from './errors.js';

export const CREDIT_KINDS = ['ai', 'x_api', 'sms', 'whatsapp', 'seo', 'video'] as const;
export type CreditKind = (typeof CREDIT_KINDS)[number];

export interface LedgerLine {
  kind: CreditKind;
  delta: number;
  balanceAfter: number;
  reason: string;
}

/** Next ledger line. Debits never take a balance below zero. */
export function applyDelta(kind: CreditKind, balance: number, delta: number, reason: string): LedgerLine {
  if (!Number.isInteger(delta) || delta === 0) throw new RangeError('delta must be a non-zero integer');
  if (balance + delta < 0) throw new InsufficientCreditsError(kind, balance, -delta);
  return { kind, delta, balanceAfter: balance + delta, reason };
}

/** Plan allowance for the period plus purchased credits minus use; what the Credits tab shows. */
export function usageSummary(lines: { delta: number; reason: string }[]) {
  let granted = 0;
  let bought = 0;
  let used = 0;
  let refunded = 0;
  for (const l of lines) {
    if (l.delta > 0 && l.reason.startsWith('purchase')) bought += l.delta;
    else if (l.delta > 0 && l.reason.startsWith('refund')) refunded += l.delta;
    else if (l.delta > 0) granted += l.delta;
    else used += -l.delta;
  }
  return { granted, bought, used, refunded, balance: granted + bought + refunded - used };
}

export const LOW_BALANCE_RATIO = 0.1;
export const isLow = (balance: number, allowance: number) =>
  allowance > 0 && balance <= Math.ceil(allowance * LOW_BALANCE_RATIO);
