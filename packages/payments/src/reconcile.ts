/**
 * Reconciliation: decides, for each open payment, whether to ask the provider, look it up by our id, expire it or
 * wait. Pure, so the worker job and its tests share one rule set.
 */
import type { Provider, Status } from './types.js';

export interface OpenPayment {
  id: string;
  provider: Provider;
  status: Status;
  externalRef: string | null;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date | null;
}

export type ReconcileAction = 'check' | 'lookup' | 'expire' | 'wait';

/** Default windows: push prompts expire after 10 minutes, hosted links when the provider says so (or 24 h). */
export const PUSH_WINDOW_MS = 10 * 60_000;
export const LINK_WINDOW_MS = 24 * 3600_000;
/** Wait this long after the last change before polling (callbacks normally arrive within seconds). */
export const SETTLE_MS = 60_000;

export function reconcileAction(p: OpenPayment, now: Date): ReconcileAction {
  if (p.status !== 'initiated' && p.status !== 'pending') return 'wait';
  const age = now.getTime() - p.createdAt.getTime();
  const expiry = p.expiresAt?.getTime() ?? p.createdAt.getTime() + PUSH_WINDOW_MS;
  if (!p.externalRef) {
    // no reference: the create answer was lost. Fapshi can be searched by our id; others wait for a callback.
    if (now.getTime() > expiry) return p.provider === 'fapshi' ? 'lookup' : 'expire';
    return p.provider === 'fapshi' && age > SETTLE_MS ? 'lookup' : 'wait';
  }
  if (now.getTime() > expiry + SETTLE_MS) return 'check';
  if (now.getTime() - p.updatedAt.getTime() < SETTLE_MS) return 'wait';
  return 'check';
}

/** After a check: the provider still says pending but our window has passed. */
export function shouldExpire(
  p: Pick<OpenPayment, 'createdAt' | 'expiresAt'>,
  providerStatus: Status,
  now: Date,
): boolean {
  if (providerStatus !== 'pending' && providerStatus !== 'initiated') return false;
  const expiry = p.expiresAt?.getTime() ?? p.createdAt.getTime() + PUSH_WINDOW_MS;
  return now.getTime() > expiry + SETTLE_MS;
}

/** Amount or currency reported by the provider differs from ours: never credit, flag for a person. */
export function mismatch(
  ours: { amountMinor: number; currency: string },
  theirs: { amountMinor?: number | undefined; currency?: string | undefined },
): string | null {
  if (theirs.amountMinor !== undefined && theirs.amountMinor !== ours.amountMinor) return 'amount_mismatch';
  if (theirs.currency && theirs.currency.toUpperCase() !== ours.currency.toUpperCase())
    return 'currency_mismatch';
  return null;
}
