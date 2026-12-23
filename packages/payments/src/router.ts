/**
 * Picks the provider for a payment and applies the failover rule: Campay first for mobile money, Fapshi second;
 * cards go to Stripe only when it is enabled. A create that failed BEFORE reaching the provider (not_sent) moves on
 * to the next rail. An ambiguous failure never does: for Fapshi we look the payment up by our id; otherwise the
 * payment stays open and the callback or the reconciliation job settles it, so nobody is charged twice.
 */
import { ProviderError } from './errors.js';
import type { CreateInput, CreateResult, Method, PaymentAdapter, Provider } from './types.js';

export interface Attempt {
  provider: Provider;
  outcome: 'created' | 'not_sent' | 'ambiguous' | 'found_after_timeout' | 'rejected' | 'error';
  code?: string | undefined;
}

export interface RouteResult {
  provider: Provider;
  result: CreateResult;
  attempts: Attempt[];
  /** the request may have reached the provider but we have no answer: keep the payment open, do not retry */
  ambiguous: boolean;
}

export class PaymentRouter {
  constructor(
    readonly adapters: Partial<Record<Provider, PaymentAdapter>>,
    readonly opts: { stripeEnabled: boolean; order?: Provider[] } = { stripeEnabled: false },
  ) {}

  /** Providers that can take this method, in order of preference. */
  plan(method: Method, preferred?: Provider): Provider[] {
    const base: Provider[] =
      method === 'card'
        ? this.opts.stripeEnabled
          ? ['stripe']
          : []
        : (this.opts.order ?? ['campay', 'fapshi']).filter((p) => p !== 'stripe');
    const list = base.filter((p) => this.adapters[p]?.methods.includes(method));
    if (preferred && list.includes(preferred)) return [preferred, ...list.filter((p) => p !== preferred)];
    return list;
  }

  available(): Method[] {
    return (['mtn_momo', 'orange_money', 'card'] as const).filter((m) => this.plan(m).length > 0);
  }

  async create(input: CreateInput, preferred?: Provider): Promise<RouteResult> {
    const plan = this.plan(input.method, preferred);
    if (!plan.length) throw new ProviderError(preferred ?? 'campay', 'rejected', 'method_unavailable');
    const attempts: Attempt[] = [];
    let last: ProviderError | null = null;
    for (const p of plan) {
      const a = this.adapters[p]!;
      try {
        const result = await a.create(input);
        attempts.push({ provider: p, outcome: 'created' });
        return { provider: p, result, attempts, ambiguous: false };
      } catch (e) {
        if (!(e instanceof ProviderError)) throw e;
        last = e;
        if (e.kind === 'not_sent') {
          attempts.push({ provider: p, outcome: 'not_sent', code: e.code });
          continue;
        }
        if (e.kind === 'ambiguous') {
          if (a.findByPaymentId) {
            try {
              const found = await a.findByPaymentId(input.paymentId);
              if (found) {
                attempts.push({ provider: p, outcome: 'found_after_timeout' });
                return {
                  provider: p,
                  result: { externalRef: found.externalRef, status: found.status },
                  attempts,
                  ambiguous: false,
                };
              }
            } catch {
              /* lookup failed too: still ambiguous */
            }
          }
          attempts.push({ provider: p, outcome: 'ambiguous', code: e.code });
          return { provider: p, result: { externalRef: null, status: 'pending' }, attempts, ambiguous: true };
        }
        attempts.push({ provider: p, outcome: e.kind === 'rejected' ? 'rejected' : 'error', code: e.code });
        throw Object.assign(e, { attempts });
      }
    }
    throw Object.assign(last ?? new ProviderError(plan[0]!, 'not_sent', 'unreachable'), { attempts });
  }
}
