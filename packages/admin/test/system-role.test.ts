import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Guard for docs/security/SYSTEM-ROLE-USES.md: the md_system connection (BYPASSRLS) may only be used from the files and
 * in the ways listed there. A new use fails this test until it is reviewed and added to the register.
 */
const ALLOWED: Record<string, string[]> = {
  'data-requests.ts': [
    '$transaction',
    'authToken',
    'featureFlag',
    'membership',
    'oAuthIdentity',
    'recoveryCode',
    'session',
    'tenant',
    'user',
    'webauthnCredential',
  ],
};

describe('md_system (BYPASSRLS) usage register: shared admin logic', () => {
  const root = join(import.meta.dirname, '..', 'src');
  const uses = new Map<string, Set<string>>();
  for (const f of readdirSync(root).filter((n) => n.endsWith('.ts'))) {
    for (const m of readFileSync(join(root, f), 'utf8').matchAll(/sysDb\.(\$?\w+)/g)) {
      if (!uses.has(f)) uses.set(f, new Set());
      uses.get(f)!.add(m[1]!);
    }
  }
  it('only registered files use the system connection', () => {
    expect([...uses.keys()].filter((f) => !ALLOWED[f])).toEqual([]);
  });
  it('each file uses only its registered operations', () => {
    const extra = [...uses].flatMap(([f, s]) =>
      [...s].filter((t) => !ALLOWED[f]!.includes(t)).map((t) => `${f}: ${t}`),
    );
    expect(extra).toEqual([]);
  });
  it('runs no raw SQL through the system connection', () => {
    for (const f of uses.keys())
      expect(
        [...uses.get(f)!].filter((t) => t.startsWith('$queryRaw') || t.startsWith('$executeRaw')),
        f,
      ).toEqual([]);
  });
});
