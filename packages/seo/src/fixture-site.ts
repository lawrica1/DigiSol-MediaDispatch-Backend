/**
 * Serves the sample website in fixtures/site/ in process (SEO_MODE=sandbox and tests): https://mboa-foods.demo.example.
 * Adds what static files cannot: a two-hop redirect chain, a generated 1.2 MB page and 404s.
 */
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FetchFn } from './crawl.js';

export const FIXTURE_ORIGIN = 'https://mboa-foods.demo.example';
const ROOT = fileURLToPath(new URL('../fixtures/site/', import.meta.url));

const BIG = () => {
  const para =
    '<p>Our story starts in a small kitchen in Molyko. This sample page is long on purpose so the audit flags its size.</p>\n';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Our story · Mboa Foods (sample site)</title>
<meta name="description" content="The long story of the sample kitchen.">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta property="og:title" content="Mboa Foods"><meta property="og:image" content="${FIXTURE_ORIGIN}/img/og.jpg"></head>
<body><h1>Our story</h1>${para.repeat(Math.ceil(1_200_000 / para.length))}<a href="/">Home</a></body></html>`;
};

export function fixtureSiteFetch(): FetchFn {
  return async (input) => {
    const url = new URL(input);
    if (url.origin !== FIXTURE_ORIGIN)
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    const p = url.pathname;
    const redirect = (to: string) => new Response(null, { status: 301, headers: { location: to } });
    if (p === '/old-offers') return redirect('/offers-2025');
    if (p === '/offers-2025') return redirect(`${FIXTURE_ORIGIN}/offers`);
    if (p === '/big')
      return new Response(BIG(), { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    const candidates = p.endsWith('/') ? [`${p}index.html`] : [p, `${p}.html`];
    for (const c of candidates) {
      const file = ROOT + c.replace(/^\/+/, '');
      if (
        !c.includes('..') &&
        !c.endsWith('expected.json') &&
        statSync(file, { throwIfNoEntry: false })?.isFile()
      ) {
        const type = c.endsWith('.xml')
          ? 'application/xml'
          : c.endsWith('.txt')
            ? 'text/plain'
            : 'text/html; charset=utf-8';
        return new Response(readFileSync(file), { status: 200, headers: { 'content-type': type } });
      }
    }
    return new Response(
      '<!DOCTYPE html><html lang="en"><head><title>Not found</title></head><body><h1>Not found</h1></body></html>',
      { status: 404, headers: { 'content-type': 'text/html' } },
    );
  };
}
