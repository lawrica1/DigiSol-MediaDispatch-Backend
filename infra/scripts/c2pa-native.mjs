// Puts the right C2PA (Content Credentials) native module in place on Windows and macOS development machines.
// @contentauth/c2pa-node ships a Linux x64 binary in dist/index.node; its own postinstall would fetch the other
// platforms' builds, but it is disabled (allowBuilds in pnpm-workspace.yaml) and skips itself inside a pnpm
// workspace anyway, and it does not check what it downloads. This script fetches the official release asset for
// the installed version, checks it against the SHA-256 pinned below, and replaces dist/index.node. Linux (CI and
// the production images) is left alone. Never fails the install: without the module, Content Credentials stay off.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const VERSION = '0.12.3';
// sha256 of c2pa-node_<target>-v<VERSION>.zip from github.com/contentauth/c2pa-js releases (checked 2026-12-27)
const TARGETS = {
  'win32-x64': ['x86_64-pc-windows-msvc', '32c886d51cd949a9a6504517075895d280e4533a98297316da62cc5addba1992'],
  'darwin-arm64': [
    'aarch64-apple-darwin',
    'c95d4299c05748d4cf10ed77dc7fc2b25e8aa0a925f126874fc9c0cb7c6ac6f4',
  ],
  'darwin-x64': ['x86_64-apple-darwin', '9017a90b6bac5df32528800d64dd95514ed1e56a1134dffcabc0b10a3e1f3a3b'],
};

const warn = (msg) => console.warn(`c2pa-native: ${msg}; Content Credentials stay off on this machine.`);

async function main() {
  const target = TARGETS[`${process.platform}-${process.arch}`];
  if (!target) return; // Linux x64 uses the shipped binary
  const root = resolve(import.meta.dirname, '../..');
  let pkgDir;
  try {
    const req = createRequire(join(root, 'packages/media/package.json'));
    pkgDir = resolve(dirname(req.resolve('@contentauth/c2pa-node')), '..');
  } catch {
    return; // not installed (yet)
  }
  const binary = join(pkgDir, 'dist/index.node');
  try {
    createRequire(import.meta.url)(binary);
    return; // already loads
  } catch {
    // wrong platform: fetch the right one below
  }
  const version = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version;
  if (version !== VERSION)
    return warn(
      `c2pa-node is ${version} but hashes are pinned for ${VERSION} (update infra/scripts/c2pa-native.mjs)`,
    );
  const [name, sha256] = target;
  const tag = encodeURIComponent(`@contentauth/c2pa-node@${VERSION}`);
  const url = `https://github.com/contentauth/c2pa-js/releases/download/${tag}/c2pa-node_${name}-v${VERSION}.zip`;
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) return warn(`download failed (${res.status})`);
  const zip = Buffer.from(await res.arrayBuffer());
  if (createHash('sha256').update(zip).digest('hex') !== sha256)
    return warn('downloaded file does not match the pinned SHA-256');
  const tmp = mkdtempSync(join(tmpdir(), 'c2pa-'));
  try {
    writeFileSync(join(tmp, 'a.zip'), zip);
    // bsdtar reads zip files: built into Windows 10+ (System32) and macOS (/usr/bin)
    const tar =
      process.platform === 'win32'
        ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
        : '/usr/bin/tar';
    execFileSync(tar, ['-xf', join(tmp, 'a.zip'), '-C', tmp]);
    copyFileSync(join(tmp, 'index.node'), binary);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`c2pa-native: installed the ${name} build of c2pa-node ${VERSION}`);
}

main().catch((e) => warn(e instanceof Error ? e.message : String(e)));
