/** Shared payment types. Amounts are integers in the currency's minor unit; XAF, XOF have no decimals (minor = major). */
export const PROVIDERS = ['campay', 'fapshi', 'stripe'] as const;
export type Provider = (typeof PROVIDERS)[number];
export const METHODS = ['mtn_momo', 'orange_money', 'card'] as const;
export type Method = (typeof METHODS)[number];
export const STATUSES = ['initiated', 'pending', 'succeeded', 'failed', 'expired', 'refunded'] as const;
export type Status = (typeof STATUSES)[number];

export interface CreateInput {
  /** our payment id: sent as the provider's external reference so callbacks can always be matched */
  paymentId: string;
  amountMinor: number;
  currency: string;
  method: Method;
  /** E.164 (+2376XXXXXXXX) for mobile money */
  phone?: string | undefined;
  email?: string | undefined;
  description: string;
  /** where hosted pages send the payer back */
  returnUrl: string;
  cancelUrl?: string | undefined;
  idempotencyKey: string;
}

export interface CreateResult {
  externalRef: string | null;
  status: Status;
  checkoutUrl?: string | undefined;
  ussdCode?: string | undefined;
  operator?: string | undefined;
  expiresAt?: Date | undefined;
}

export interface StatusResult {
  externalRef: string;
  status: Status;
  amountMinor?: number | undefined;
  currency?: string | undefined;
  operatorRef?: string | undefined;
  failureCode?: string | undefined;
  /** our payment id as the provider echoes it back */
  paymentId?: string | undefined;
}

export interface WebhookInput {
  headers: Record<string, string | string[] | undefined>;
  query: Record<string, string | undefined>;
  rawBody: string;
}

/** A verified webhook. For Campay and Fapshi it is only a hint: the status is always confirmed with the provider. */
export interface WebhookEvent {
  eventId: string;
  provider: Provider;
  externalRef?: string | undefined;
  paymentId?: string | undefined;
  status?: Status | undefined;
  /** true when the event itself is authoritative (Stripe signed events); false = confirm with status() first */
  authoritative: boolean;
  type: string;
  /** provider's own payment id when it differs from externalRef (Stripe PaymentIntent) */
  providerPaymentRef?: string | undefined;
}

export interface RefundResult {
  externalRef: string;
  status: 'pending' | 'succeeded' | 'failed';
}

export interface PaymentAdapter {
  readonly provider: Provider;
  readonly methods: readonly Method[];
  create(input: CreateInput): Promise<CreateResult>;
  status(externalRef: string): Promise<StatusResult>;
  /** Find a payment by our id when a create timed out (no idempotency at the provider). */
  findByPaymentId?(paymentId: string): Promise<StatusResult | null>;
  refund?(p: {
    externalRef: string;
    amountMinor: number;
    currency: string;
    phone?: string | undefined;
    paymentId: string;
  }): Promise<RefundResult>;
  parseWebhook(input: WebhookInput): Promise<WebhookEvent>;
}

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;
