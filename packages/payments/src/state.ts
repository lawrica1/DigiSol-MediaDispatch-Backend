import { PaymentStateError } from './errors.js';
import type { Status } from './types.js';

/**
 * Payment state machine. initiated → pending → succeeded | failed | expired; succeeded → refunded.
 * A late success after we expired a payment is accepted (the payer approved after our window, money moved), and the
 * caller flags it for review. Failed and refunded are final.
 */
const NEXT: Record<Status, readonly Status[]> = {
  initiated: ['pending', 'succeeded', 'failed', 'expired'],
  pending: ['succeeded', 'failed', 'expired'],
  succeeded: ['refunded'],
  expired: ['succeeded'],
  failed: [],
  refunded: [],
};

export const isFinal = (s: Status) => s === 'failed' || s === 'refunded' || s === 'succeeded';
export const isOpen = (s: Status) => s === 'initiated' || s === 'pending';

export interface Transition {
  from: Status;
  to: Status;
  changed: boolean;
  /** a success reported after we had expired the payment */
  late: boolean;
}

/** Same status again is a no-op (webhooks and polls repeat). Anything not allowed throws. */
export function transition(from: Status, to: Status): Transition {
  if (from === to) return { from, to, changed: false, late: false };
  if (!NEXT[from].includes(to)) throw new PaymentStateError(from, to);
  return { from, to, changed: true, late: from === 'expired' && to === 'succeeded' };
}

/** Like transition() but returns null instead of throwing (for reconciliation, where stale reports are normal). */
export function tryTransition(from: Status, to: Status): Transition | null {
  try {
    return transition(from, to);
  } catch {
    return null;
  }
}
