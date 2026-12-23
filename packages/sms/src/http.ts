import { SmsError, type FetchFn, type SmsProviderId } from './types.js';

const NOT_SENT = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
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

/** Form POST with failure classification; credentials and message text never appear in errors. */
export async function postForm<T>(
  provider: SmsProviderId,
  f: FetchFn,
  url: string,
  form: Record<string, string>,
  headers: Record<string, string>,
): Promise<T> {
  let res: Response;
  try {
    res = await f(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
        ...headers,
      },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    const code = causeCode(e);
    throw new SmsError(
      provider,
      code && NOT_SENT.has(code) ? 'not_sent' : 'ambiguous',
      code && NOT_SENT.has(code) ? 'unreachable' : 'no_response',
    );
  }
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = {};
  }
  if (res.ok) return data as T;
  if (res.status === 401 || res.status === 403) throw new SmsError(provider, 'auth', 'credentials_refused');
  if (res.status >= 500) throw new SmsError(provider, 'ambiguous', 'provider_error');
  const d = data as Record<string, unknown>;
  throw new SmsError(provider, 'rejected', String(d.code ?? d.error ?? res.status));
}
