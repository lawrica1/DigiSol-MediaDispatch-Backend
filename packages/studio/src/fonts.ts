import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

let dir: string | null = null;

/**
 * Writes the embedded IBM Plex Sans faces (from the library's fonts.css) to a folder libass can read, so burned-in
 * captions use the brand font on any worker host without installing system fonts.
 */
export function captionFontsDir(): string {
  if (dir) return dir;
  const require = createRequire(import.meta.url);
  const pkg = require.resolve('@md/creative-library/assets/fonts.css');
  const css = readFileSync(pkg, 'utf8');
  const d = mkdtempSync(join(tmpdir(), 'md-fonts-'));
  [...css.matchAll(/url\(data:font\/woff2;base64,([^)]+)\)/g)].forEach((m, i) =>
    writeFileSync(join(d, `plex-${i}.woff2`), Buffer.from(m[1]!, 'base64')),
  );
  dir = d;
  return d;
}
