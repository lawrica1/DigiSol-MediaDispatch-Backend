export type SmsProviderId = 'twilio' | 'africastalking';
export type SmsStatus = 'queued' | 'sent' | 'delivered' | 'undelivered' | 'failed';
export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface SmsSend {
  /** E.164 */
  to: string;
  body: string;
  /** our message id, echoed in status callbacks */
  messageId: string;
  /** where delivery reports go (the API's webhook URL for this provider) */
  statusCallback?: string | undefined;
}

export interface SmsResult {
  provider: SmsProviderId;
  providerRef: string;
  status: SmsStatus;
  /** provider-reported cost, as text with currency (e.g. "XAF 25.0000"), when given */
  cost?: string | undefined;
}

export interface DeliveryReport {
  provider: SmsProviderId;
  providerRef: string;
  status: SmsStatus;
  errorCode?: string | undefined;
}

export interface InboundSms {
  provider: SmsProviderId;
  from: string;
  to: string;
  text: string;
  providerRef: string;
}

export interface SmsProvider {
  readonly id: SmsProviderId;
  send(m: SmsSend): Promise<SmsResult>;
}

export type SmsFailureKind =
  'not_sent' | 'not_accepted' | 'ambiguous' | 'rejected' | 'auth' | 'invalid_signature';

export class SmsError extends Error {
  constructor(
    readonly provider: SmsProviderId,
    readonly kind: SmsFailureKind,
    readonly code: string,
  ) {
    super(`${provider}: ${kind} (${code})`);
    this.name = 'SmsError';
  }
}
