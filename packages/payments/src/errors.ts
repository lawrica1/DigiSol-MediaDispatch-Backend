import type { Provider } from './types.js';

/**
 * Why a provider call failed. The kind decides what is safe to do next:
 * - not_sent: the request never reached the provider (DNS, refused connection); safe to fail over or retry.
 * - ambiguous: it may have reached the provider (timeout, 5xx); never retry blindly, someone may be charged twice.
 * - rejected: the provider refused it (bad phone, amount, balance); show the reason, do not retry.
 * - auth: our credentials were refused; an operator must fix the configuration.
 * - throttled: we are over the provider's rate limit for this item; try again later.
 * - invalid_signature: a webhook failed verification.
 */
export type FailureKind = 'not_sent' | 'ambiguous' | 'rejected' | 'auth' | 'throttled' | 'invalid_signature';

export class ProviderError extends Error {
  constructor(
    readonly provider: Provider,
    readonly kind: FailureKind,
    /** stable code for the UI (e.g. invalid_phone, insufficient_balance) */
    readonly code: string,
    message?: string,
  ) {
    super(message ?? `${provider}: ${kind} (${code})`);
    this.name = 'ProviderError';
  }
}

export class PaymentStateError extends Error {
  constructor(
    readonly from: string,
    readonly to: string,
  ) {
    super(`payment cannot move from ${from} to ${to}`);
    this.name = 'PaymentStateError';
  }
}

export class InsufficientCreditsError extends Error {
  constructor(
    readonly kind: string,
    readonly balance: number,
    readonly needed: number,
  ) {
    super(`not enough ${kind} credits: ${balance} left, ${needed} needed`);
    this.name = 'InsufficientCreditsError';
  }
}
