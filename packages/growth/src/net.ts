/**
 * Outbound fetch for URLs that users type (site audits, link checks). Only http(s) on ports 80 and 443, and only to
 * public addresses: every host is resolved first and refused when any address is loopback, private, link-local,
 * carrier-grade NAT, multicast or reserved, so the crawler cannot be pointed at the platform's own network.
 * Redirects are not followed here; the crawler follows each hop itself, so every hop passes this check again.
 * The connection itself also checks the address it dials (guardedLookup), so a DNS answer that changes between the
 * check and the connection (DNS rebinding) is refused too.
 */
import { lookup } from 'node:dns/promises';
import dns from 'node:dns';
import { isIP, type LookupFunction } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;
export type Resolver = (host: string) => Promise<string[]>;

const v4 = (ip: string) => ip.split('.').map(Number) as [number, number, number, number];

export function isPublicAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b, c] = v4(ip);
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
    if (a === 169 && b === 254) return false; // link-local, cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
    if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    if (a >= 224) return false; // multicast and reserved
    return true;
  }
  if (isIP(ip) === 6) {
    const s = ip.toLowerCase();
    if (s === '::' || s === '::1') return false;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (mapped) return isPublicAddress(mapped[1]!);
    if (/^f[cd]/.test(s)) return false; // unique local
    if (/^fe[89ab]/.test(s)) return false; // link-local
    if (/^ff/.test(s)) return false; // multicast
    if (s.startsWith('2001:db8') || s.startsWith('64:ff9b')) return false;
    return true;
  }
  return false;
}

const systemResolver: Resolver = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

export class BlockedUrlError extends Error {
  constructor(readonly reason: 'scheme' | 'port' | 'credentials' | 'private_address' | 'unresolvable') {
    super(`url refused: ${reason}`);
    this.name = 'BlockedUrlError';
  }
}

/** Throws BlockedUrlError unless the URL may be fetched. */
export async function assertPublicUrl(raw: string, resolve: Resolver = systemResolver): Promise<URL> {
  const u = new URL(raw);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new BlockedUrlError('scheme');
  if (u.username || u.password) throw new BlockedUrlError('credentials');
  if (u.port && u.port !== '80' && u.port !== '443') throw new BlockedUrlError('port');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  let addrs: string[];
  if (isIP(host)) addrs = [host];
  else {
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.internal') ||
      host.endsWith('.local')
    )
      throw new BlockedUrlError('private_address');
    try {
      addrs = await resolve(host);
    } catch {
      throw new BlockedUrlError('unresolvable');
    }
  }
  if (!addrs.length) throw new BlockedUrlError('unresolvable');
  if (!addrs.every(isPublicAddress)) throw new BlockedUrlError('private_address');
  return u;
}

/** dns.lookup that refuses non-public answers; used by the connection pool of publicFetch. */
export const guardedLookup: LookupFunction = (hostname, options, cb) => {
  dns.lookup(hostname, { ...options, all: true, verbatim: true }, (err, addresses) => {
    if (err) return cb(err, '', 4);
    const list = addresses as dns.LookupAddress[];
    if (!list.length || !list.every((a) => isPublicAddress(a.address)))
      return cb(Object.assign(new Error('blocked address'), { code: 'ENOTFOUND' }), '', 4);
    if ((options as dns.LookupOptions).all)
      return (cb as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, list);
    cb(null, list[0]!.address, list[0]!.family);
  });
};

let agent: Agent | null = null;
const guardedFetch: FetchFn = (input, init) =>
  undiciFetch(input, {
    ...(init as object),
    dispatcher: (agent ??= new Agent({ connect: { lookup: guardedLookup }, connections: 16 })),
  }) as unknown as Promise<Response>;

/**
 * A fetch that refuses non-public targets and never follows redirects. A refused target behaves like a host that
 * does not exist (the crawler records it as unreachable), so nothing about the internal network leaks back.
 */
export function publicFetch(base: FetchFn = guardedFetch, resolve: Resolver = systemResolver): FetchFn {
  return async (input, init) => {
    try {
      await assertPublicUrl(input, resolve);
    } catch (e) {
      throw Object.assign(new TypeError('fetch failed'), {
        cause: { code: 'ENOTFOUND', blocked: (e as BlockedUrlError).reason },
      });
    }
    return base(input, { ...init, redirect: 'manual' });
  };
}
