import { ProviderError } from './errors.js';
import type { FetchFn, Provider } from './types.js';

/** Connection errors that prove the request was never delivered. Anything else after sending is ambiguous. */
const NOT_SENT = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'CERT_HAS_EXPIRED',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function causeCode(e: unknown): string | undefined {
  let c: unknown = e;
  for (let i = 0; i < 4 && c && typeof c === 'object'; i++) {
    const code = (c as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    c = (c as { cause?: unknown }).cause;
  }
  return undefined;
}

export interface CallOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  /** a create call: 5xx and timeouts are ambiguous; for reads they are simply retryable */
  mutating?: boolean;
}

/** JSON call with error classification. Never puts credentials or bodies into error messages. */
export async function callJson<T>(
  provider: Provider,
  fetchFn: FetchFn,
  url: string,
  o: CallOptions = {},
): Promise<T> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: o.method ?? 'GET',
      headers: {
        accept: 'application/json',
        ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...o.headers,
      },
      ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
      signal: AbortSignal.timeout(o.timeoutMs ?? 20_000),
    });
  } catch (e) {
    const code = causeCode(e);
    if (code && NOT_SENT.has(code)) throw new ProviderError(provider, 'not_sent', 'unreachable');
    throw new ProviderError(provider, o.mutating ? 'ambiguous' : 'throttled', 'no_response');
  }
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }
  if (res.ok) return data as T;
  if (res.status === 401 || res.status === 403)
    throw new ProviderError(provider, 'auth', 'credentials_refused');
  if (res.status === 429) throw new ProviderError(provider, 'throttled', 'rate_limited');
  if (res.status >= 500)
    throw new ProviderError(provider, o.mutating ? 'ambiguous' : 'throttled', 'provider_error');
  const d = (data ?? {}) as Record<string, unknown>;
  const code = String(d.error_code ?? d.code ?? d.error ?? 'rejected');
  throw new ProviderError(
    provider,
    'rejected',
    code,
    `${provider} refused the request (${res.status} ${code})`,
  );
}

export const header = (
  h: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined => {
  const k = Object.keys(h).find((x) => x.toLowerCase() === name.toLowerCase());
  const v = k ? h[k] : undefined;
  return Array.isArray(v) ? v[0] : v;
};
