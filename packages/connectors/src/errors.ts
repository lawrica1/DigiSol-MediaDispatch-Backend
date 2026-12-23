import type { ChannelHealth, PlatformId } from './types.js';

export type ErrorKind =
  | 'auth' // token invalid or expired: reconnect
  | 'permission' // scope removed or role lost
  | 'validation' // platform rejected the content: Fix & retry
  | 'policy' // content refused by platform policy
  | 'rate_limit' // try later, honour retryAfterMs
  | 'quota' // daily cap reached: next window
  | 'platform' // 5xx or platform says transient
  | 'network'; // timeout, reset, DNS

const RETRYABLE: Record<ErrorKind, boolean> = {
  auth: false,
  permission: false,
  validation: false,
  policy: false,
  rate_limit: true,
  quota: true,
  platform: true,
  network: true,
};

const HEALTH: Partial<Record<ErrorKind, ChannelHealth>> = {
  auth: 'reconnect_needed',
  permission: 'permission_missing',
  rate_limit: 'rate_limited',
  quota: 'rate_limited',
  platform: 'platform_outage',
};

/**
 * One error type for every platform. `kind` decides retry and channel health; `platformCode` and `detail` keep
 * what the platform said (logged, and shown to admins) without leaking tokens.
 */
export class ConnectorError extends Error {
  readonly platform: PlatformId;
  readonly kind: ErrorKind;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;
  readonly httpStatus: number | undefined;
  readonly platformCode: string | undefined;
  /** True when the request may have reached the platform (timeout after send): check before retrying. */
  readonly ambiguous: boolean;

  constructor(
    platform: PlatformId,
    kind: ErrorKind,
    detail: string,
    opts: {
      retryAfterMs?: number;
      httpStatus?: number;
      platformCode?: string | number;
      ambiguous?: boolean;
    } = {},
  ) {
    super(detail);
    this.name = 'ConnectorError';
    this.platform = platform;
    this.kind = kind;
    this.retryable = RETRYABLE[kind];
    this.retryAfterMs = opts.retryAfterMs;
    this.httpStatus = opts.httpStatus;
    this.platformCode = opts.platformCode === undefined ? undefined : String(opts.platformCode);
    this.ambiguous = opts.ambiguous ?? false;
  }

  get channelHealth(): ChannelHealth | undefined {
    return HEALTH[this.kind];
  }

  toJSON() {
    return {
      platform: this.platform,
      kind: this.kind,
      retryable: this.retryable,
      retryAfterMs: this.retryAfterMs,
      httpStatus: this.httpStatus,
      platformCode: this.platformCode,
      ambiguous: this.ambiguous,
      message: this.message,
    };
  }
}

export function isConnectorError(e: unknown): e is ConnectorError {
  return e instanceof ConnectorError;
}

/** Default mapping from HTTP status when a platform gives nothing more specific. */
export function kindFromStatus(status: number): ErrorKind {
  if (status === 401) return 'auth';
  if (status === 403) return 'permission';
  if (status === 429) return 'rate_limit';
  if (status >= 500) return 'platform';
  return 'validation';
}

/** Parses `Retry-After` (seconds or HTTP date) and `x-rate-limit-reset` / `x-ratelimit-reset` (epoch seconds). */
export function retryAfterFrom(headers: Headers, now = Date.now()): number | undefined {
  const ra = headers.get('retry-after');
  if (ra) {
    const secs = Number(ra);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const at = Date.parse(ra);
    if (!Number.isNaN(at)) return Math.max(0, at - now);
  }
  const reset = headers.get('x-rate-limit-reset') ?? headers.get('x-ratelimit-reset');
  if (reset && Number.isFinite(Number(reset))) return Math.max(0, Number(reset) * 1000 - now);
  return undefined;
}
