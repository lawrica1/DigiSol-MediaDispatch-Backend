import { ConnectorError, kindFromStatus, retryAfterFrom, type ErrorKind } from './errors.js';
import type { ConnectorContext, PlatformId } from './types.js';

export interface CallOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  headers?: Record<string, string>;
  /** JSON body (sets content-type), form body (URLSearchParams), or raw bytes. */
  json?: unknown;
  form?: URLSearchParams;
  body?: Uint8Array | FormData;
  timeoutMs?: number;
  /** Platform-specific error classification from the parsed error body. */
  classify?: (status: number, body: unknown) => { kind: ErrorKind; code?: string | number } | undefined;
}

export interface HttpResult<T> {
  status: number;
  headers: Headers;
  data: T;
}

const SECRET_PARAMS = /([?&](?:access_token|client_secret|code|refresh_token|key)=)[^&]+/gi;

/** Removes secrets from a URL before it is put in an error message or a log. */
export function redactUrl(url: string): string {
  return url.replace(SECRET_PARAMS, '$1***');
}

function errorText(body: unknown): string {
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    const e = (b.error ?? b) as Record<string, unknown> | string;
    if (typeof e === 'string') return e;
    const msg = e.message ?? e.error_description ?? b.detail ?? b.title ?? b.description;
    if (typeof msg === 'string') return msg;
  }
  return typeof body === 'string' ? body.slice(0, 300) : 'request failed';
}

/**
 * The only way connectors talk to platforms. Adds a timeout, parses JSON, and turns every failure into a
 * `ConnectorError` with a retry decision. A network failure on a non-GET request is marked ambiguous: the
 * platform may have accepted it, so the worker looks for an existing post before retrying.
 */
export async function call<T = unknown>(
  platform: PlatformId,
  ctx: ConnectorContext,
  url: string,
  opts: CallOptions = {},
): Promise<HttpResult<T>> {
  const method = opts.method ?? (opts.json || opts.form || opts.body ? 'POST' : 'GET');
  const headers: Record<string, string> = { accept: 'application/json', ...opts.headers };
  let body: RequestInit['body'];
  if (opts.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.json);
  } else if (opts.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = opts.form.toString();
  } else if (opts.body) {
    body = opts.body as RequestInit['body'];
  }

  let res: Response;
  try {
    res = await ctx.fetch(url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
      redirect: 'error',
    });
  } catch (e) {
    throw new ConnectorError(platform, 'network', `${method} ${redactUrl(url)}: ${(e as Error).message}`, {
      ambiguous: method !== 'GET',
    });
  }

  const text = await res.text();
  let data: unknown = text;
  if (text && (res.headers.get('content-type') ?? '').includes('json')) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (res.ok) return { status: res.status, headers: res.headers, data: data as T };

  const c = opts.classify?.(res.status, data);
  const kind = c?.kind ?? kindFromStatus(res.status);
  throw new ConnectorError(
    platform,
    kind,
    `${method} ${redactUrl(url)} → ${res.status}: ${errorText(data)}`,
    {
      httpStatus: res.status,
      platformCode: c?.code,
      retryAfterMs: retryAfterFrom(res.headers),
    },
  );
}

/** Collects a media item into one buffer (used for small uploads: images, Telegram, X images). */
export async function readAll(
  ctx: ConnectorContext,
  item: Parameters<ConnectorContext['media']['chunks']>[0],
) {
  const parts: Uint8Array[] = [];
  for await (const c of ctx.media.chunks(item, 4 * 1024 * 1024)) parts.push(c);
  return new Uint8Array(Buffer.concat(parts));
}

/** OAuth 2.0 authorization-code + PKCE URL builder. */
export function oauthUrl(base: string, params: Record<string, string>): string {
  const u = new URL(base);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

export function expiresAt(seconds: unknown, now: Date): string | undefined {
  const s = Number(seconds);
  return Number.isFinite(s) && s > 0 ? new Date(now.getTime() + s * 1000).toISOString() : undefined;
}
