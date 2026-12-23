/**
 * Test transport: a `fetch` that answers from documented fixtures and records every request, so connector
 * tests run the real request-building and error-mapping code without network access.
 */
import type { MediaItem, MediaReader } from '../types.js';

export interface FixtureRoute {
  method?: string;
  /** Substring or pattern matched against the full URL. */
  url: string | RegExp;
  status?: number;
  json?: unknown;
  text?: string;
  headers?: Record<string, string>;
  /** Answer only this many times (then the next matching route is used). */
  times?: number;
  /** Throw a network error instead of answering. */
  networkError?: string;
  /** Doc page the response shape comes from. */
  source?: string;
}

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

async function readBody(init?: RequestInit): Promise<unknown> {
  const b = init?.body;
  if (b === undefined || b === null) return undefined;
  if (typeof b === 'string') {
    try {
      return JSON.parse(b);
    } catch {
      return b;
    }
  }
  if (b instanceof FormData) {
    const o: Record<string, unknown> = {};
    for (const [k, v] of b.entries()) o[k] = typeof v === 'string' ? v : `<blob ${(v as Blob).size}>`;
    return o;
  }
  if (b instanceof Uint8Array) return `<bytes ${b.byteLength}>`;
  return String(b);
}

export class FixtureFetch {
  readonly calls: RecordedRequest[] = [];
  readonly #routes: (FixtureRoute & { used: number })[];

  constructor(routes: FixtureRoute[]) {
    this.#routes = routes.map((r) => ({ ...r, used: 0 }));
  }

  add(...routes: FixtureRoute[]): this {
    this.#routes.unshift(...routes.map((r) => ({ ...r, used: 0 })));
    return this;
  }

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    this.calls.push({ method, url, headers, body: await readBody(init) });

    const route = this.#routes.find(
      (r) =>
        (!r.method || r.method === method) &&
        (typeof r.url === 'string' ? url.includes(r.url) : r.url.test(url)) &&
        (r.times === undefined || r.used < r.times),
    );
    if (!route) throw new Error(`no fixture for ${method} ${url}`);
    route.used++;
    if (route.networkError) throw new TypeError(route.networkError);
    const h = new Headers(route.headers);
    let body: string | null = route.text ?? null;
    if (route.json !== undefined) {
      body = JSON.stringify(route.json);
      if (!h.has('content-type')) h.set('content-type', 'application/json');
    }
    const status = route.status ?? 200;
    return new Response(status === 204 || status === 308 ? null : body, { status, headers: h });
  };

  /** Requests whose URL contains `part`. */
  find(part: string): RecordedRequest[] {
    return this.calls.filter((c) => c.url.includes(part));
  }
}

/** Media reader over in-memory bytes (size taken from the item, filled with a repeating pattern). */
export class MemoryMedia implements MediaReader {
  async *chunks(item: MediaItem, size: number): AsyncIterable<Uint8Array> {
    let left = item.bytes;
    while (left > 0) {
      const n = Math.min(size, left);
      yield new Uint8Array(n).fill(7);
      left -= n;
    }
  }
}

export const TEST_APP = {
  clientId: 'test-client',
  clientSecret: 'test-secret-123',
  redirectUri: 'https://app.example.test/api/channels/callback',
};
