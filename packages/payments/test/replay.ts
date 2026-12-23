/** Replays recorded provider responses: each route is "METHOD /path" → fixture (status + body), or a function. */
import { readFileSync } from 'node:fs';
import type { FetchFn } from '../src/types.js';

export interface Recorded {
  status: number;
  body: unknown;
}
export type Route = Recorded | ((url: URL, body: string) => Recorded | Promise<Recorded>);

export const fixture = (name: string): Recorded =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')) as Recorded;

export function replay(routes: Record<string, Route | Route[]>) {
  const calls: { method: string; path: string; headers: Record<string, string>; body: string }[] = [];
  const queues = new Map<string, Route[]>();
  const fn: FetchFn = async (input, init) => {
    const url = new URL(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const key = `${method} ${url.pathname}`;
    const body = typeof init?.body === 'string' ? init.body : '';
    const headers = Object.fromEntries(new Headers(init?.headers as HeadersInit).entries());
    calls.push({ method, path: url.pathname, headers, body });
    let r = routes[key];
    if (Array.isArray(r)) {
      if (!queues.has(key)) queues.set(key, [...r]);
      const q = queues.get(key)!;
      r = q.length > 1 ? q.shift()! : q[0]!;
    }
    if (!r) return new Response(JSON.stringify({ message: `no fixture for ${key}` }), { status: 404 });
    const rec = typeof r === 'function' ? await r(url, body) : r;
    return new Response(rec.body === undefined ? '' : JSON.stringify(rec.body), {
      status: rec.status,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetch: fn, calls };
}

export const refused: FetchFn = async () => {
  throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
};
export const timedOut: FetchFn = async () => {
  throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
};
