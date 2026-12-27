/**
 * Same-site crawler. Breadth-first from the start URL, honours robots.txt (our user agent, then *), follows redirects
 * by hand so chains are visible, reads at most maxBytes of each page, and never leaves the start origin except to check
 * that external links answer (optional, HEAD only).
 */
import { selectAll, selectOne } from 'css-select';
import { textContent } from 'domutils';
import type { AnyNode, Element } from 'domhandler';
import { parseDocument } from 'htmlparser2';
import robotsParser from 'robots-parser';

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface PageLink {
  href: string;
  internal: boolean;
  nofollow: boolean;
}

export interface PageImage {
  src: string;
  /** null = no alt attribute (an empty alt is a valid choice for decorative images) */
  alt: string | null;
}

export interface Page {
  url: string;
  status: number;
  /** URLs passed through before this one (redirects), oldest first */
  redirects: string[];
  contentType: string;
  bytes: number;
  depth: number;
  title: string | null;
  metaDescription: string | null;
  canonical: string | null;
  robots: string | null;
  lang: string | null;
  viewport: boolean;
  h1: string[];
  images: PageImage[];
  links: PageLink[];
  og: Record<string, string>;
  jsonLdTypes: string[];
  /** http:// resources on an https page */
  insecureResources: string[];
}

export interface CrawlResult {
  start: string;
  origin: string;
  pages: Page[];
  /** status of every URL we know about (pages and checked link targets) */
  statuses: Record<string, number>;
  blockedByRobots: string[];
  /** every redirect chain met, each from the first URL to the final one */
  redirectChains: string[][];
  sitemap: { found: boolean; urls: number };
  robotsFound: boolean;
  truncated: boolean;
}

export interface CrawlOptions {
  fetch?: FetchFn;
  maxPages?: number;
  maxDepth?: number;
  maxBytes?: number;
  userAgent?: string;
  checkExternal?: boolean;
  delayMs?: number;
}

export const CRAWLER_UA = 'MediaDispatchSiteAudit/1.0 (+https://digisolgroup.example/bot)';

/** Normalise a URL for de-duplication: no fragment, default port dropped, lower-case host. */
export function normUrl(raw: string, base?: string): string | null {
  try {
    const u = new URL(raw, base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}

async function readCapped(res: Response, max: number): Promise<{ text: string; bytes: number }> {
  const reader = res.body?.getReader();
  if (!reader) return { text: '', bytes: 0 };
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes <= max) chunks.push(value);
    else {
      await reader.cancel();
      break;
    }
  }
  return { text: Buffer.concat(chunks).toString('utf8'), bytes };
}

export function parsePage(
  html: string,
  url: string,
  origin: string,
): Omit<Page, 'status' | 'redirects' | 'contentType' | 'bytes' | 'depth'> {
  const doc = parseDocument(html);
  const all = (sel: string) => selectAll<AnyNode, Element>(sel, doc);
  const attr = (sel: string, name: string) => selectOne<AnyNode, Element>(sel, doc)?.attribs[name] ?? null;
  const text = (s: string) => s.replace(/\s+/g, ' ').trim();
  // the page title, not an inline SVG's <title> (head may be omitted, so "head > title" would miss it)
  const titleEl = selectOne<AnyNode, Element>('title:not(svg title)', doc);
  // nosemgrep -- reviewed: name is a fixed internal meta name
  const meta = (name: string) => attr(`meta[name="${name}" i]`, 'content');
  const og: Record<string, string> = {};
  for (const el of all('meta[property^="og:"]')) {
    const p = el.attribs.property;
    const c = el.attribs.content;
    if (p && c) og[p] = c;
  }
  const links: PageLink[] = [];
  for (const el of all('a[href]')) {
    const href = normUrl(el.attribs.href!, url);
    if (!href) continue;
    links.push({
      href,
      internal: new URL(href).origin === origin,
      nofollow: /\bnofollow\b/i.test(el.attribs.rel ?? ''),
    });
  }
  const images: PageImage[] = [];
  for (const el of all('img')) {
    const src = el.attribs.src;
    if (src) images.push({ src: normUrl(src, url) ?? src, alt: el.attribs.alt ?? null });
  }
  const jsonLdTypes: string[] = [];
  for (const el of all('script[type="application/ld+json"]')) {
    try {
      const j = JSON.parse(textContent(el)) as unknown;
      for (const node of Array.isArray(j) ? j : [j]) {
        const t = (node as { '@type'?: unknown })['@type'];
        for (const x of Array.isArray(t) ? t : [t]) if (typeof x === 'string') jsonLdTypes.push(x);
      }
    } catch {
      jsonLdTypes.push('invalid');
    }
  }
  const insecureResources: string[] = [];
  if (url.startsWith('https:'))
    for (const el of all('img[src], script[src], link[rel="stylesheet"][href], iframe[src]')) {
      const s = el.attribs.src ?? el.attribs.href ?? '';
      if (/^http:\/\//i.test(s)) insecureResources.push(s);
    }
  const canonical = attr('link[rel="canonical"]', 'href');
  return {
    url,
    title: titleEl ? text(textContent(titleEl)) : null,
    metaDescription: meta('description') === null ? null : text(meta('description')!),
    canonical: canonical ? normUrl(canonical, url) : null,
    robots: meta('robots'),
    lang: attr('html', 'lang'),
    viewport: meta('viewport') !== null,
    h1: all('h1').map((el) => text(textContent(el))),
    images,
    links,
    og,
    jsonLdTypes,
    insecureResources,
  };
}

export async function crawl(start: string, o: CrawlOptions = {}): Promise<CrawlResult> {
  const f = o.fetch ?? fetch;
  const ua = o.userAgent ?? CRAWLER_UA;
  const maxPages = o.maxPages ?? 200;
  const maxDepth = o.maxDepth ?? 6;
  const maxBytes = o.maxBytes ?? 2_000_000;
  const first = normUrl(start);
  if (!first) throw new RangeError('start must be an http(s) URL');
  const origin = new URL(first).origin;
  const req = (url: string, method = 'GET') =>
    f(url, {
      method,
      redirect: 'manual',
      headers: { 'user-agent': ua, accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' },
      signal: AbortSignal.timeout(15_000),
    });

  // robots.txt
  let robots: ReturnType<typeof robotsParser> | null = null;
  let robotsFound = false;
  try {
    const r = await req(`${origin}/robots.txt`);
    if (r.ok) {
      robots = robotsParser(`${origin}/robots.txt`, await r.text());
      robotsFound = true;
    }
  } catch {
    /* no robots.txt: everything allowed */
  }
  const allowed = (u: string) => !robots || robots.isAllowed(u, ua) !== false;

  // sitemap (declared in robots.txt, else /sitemap.xml)
  const sitemapUrls: string[] = [];
  let sitemapFound = false;
  for (const sm of robots?.getSitemaps().length ? robots.getSitemaps() : [`${origin}/sitemap.xml`]) {
    try {
      const r = await req(sm);
      if (!r.ok) continue;
      sitemapFound = true;
      const xml = await r.text();
      for (const m of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) {
        const u = normUrl(m[1]!);
        if (u && new URL(u).origin === origin) sitemapUrls.push(u);
      }
    } catch {
      /* ignore */
    }
  }

  const pages: Page[] = [];
  const statuses: Record<string, number> = {};
  const blocked = new Set<string>();
  const chains: string[][] = [];
  const seen = new Set<string>([first]);
  const crawled = new Set<string>();
  const queue: { url: string; depth: number }[] = [{ url: first, depth: 0 }];
  for (const u of sitemapUrls) {
    if (seen.has(u)) continue;
    seen.add(u);
    queue.push({ url: u, depth: 1 });
  }
  let truncated = false;

  while (queue.length) {
    if (pages.length >= maxPages) {
      truncated = true;
      break;
    }
    const { url, depth } = queue.shift()!;
    if (crawled.has(url)) continue;
    if (!allowed(url)) {
      blocked.add(url);
      continue;
    }
    if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
    const redirects: string[] = [];
    let cur = url;
    let res: Response | null = null;
    for (let hop = 0; hop < 6; hop++) {
      try {
        res = await req(cur);
      } catch {
        res = null;
        break;
      }
      statuses[cur] = res.status;
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        const next = normUrl(loc, cur);
        await res.body?.cancel();
        if (!next || new URL(next).origin !== origin || redirects.includes(next)) break;
        redirects.push(cur);
        cur = next;
        if (crawled.has(cur)) {
          chains.push([...redirects, cur]);
          res = null;
          break;
        }
        seen.add(cur);
        continue;
      }
      break;
    }
    if (!res) {
      if (!(url in statuses)) statuses[url] = 0;
      continue;
    }
    if (redirects.length) chains.push([...redirects, cur]);
    crawled.add(url);
    crawled.add(cur);
    const contentType = res.headers.get('content-type') ?? '';
    if (!/text\/html|application\/xhtml/i.test(contentType) || res.status >= 400) {
      await res.body?.cancel();
      if (res.status >= 400 || redirects.length)
        pages.push({
          url: cur,
          status: res.status,
          redirects,
          contentType,
          bytes: 0,
          depth,
          title: null,
          metaDescription: null,
          canonical: null,
          robots: null,
          lang: null,
          viewport: false,
          h1: [],
          images: [],
          links: [],
          og: {},
          jsonLdTypes: [],
          insecureResources: [],
        });
      continue;
    }
    const { text, bytes } = await readCapped(res, maxBytes);
    const parsed = parsePage(text, cur, origin);
    pages.push({ ...parsed, status: res.status, redirects, contentType, bytes, depth });
    if (depth >= maxDepth) continue;
    for (const l of parsed.links) {
      if (!l.internal || l.nofollow || seen.has(l.href)) continue;
      seen.add(l.href);
      queue.push({ url: l.href, depth: depth + 1 });
    }
    // canonical targets are fetched too, so a canonical pointing at a missing page is caught
    if (parsed.canonical && !seen.has(parsed.canonical) && new URL(parsed.canonical).origin === origin) {
      seen.add(parsed.canonical);
      queue.push({ url: parsed.canonical, depth: depth + 1 });
    }
  }

  if (o.checkExternal) {
    const ext = [
      ...new Set(pages.flatMap((p) => p.links.filter((l) => !l.internal).map((l) => l.href))),
    ].slice(0, 100);
    for (const u of ext) {
      try {
        const r = await f(u, {
          method: 'HEAD',
          redirect: 'follow',
          headers: { 'user-agent': ua },
          signal: AbortSignal.timeout(10_000),
        });
        statuses[u] = r.status;
      } catch {
        statuses[u] = 0;
      }
    }
  }

  return {
    start: first,
    origin,
    pages,
    statuses,
    blockedByRobots: [...blocked],
    redirectChains: chains,
    sitemap: { found: sitemapFound, urls: sitemapUrls.length },
    robotsFound,
    truncated,
  };
}
