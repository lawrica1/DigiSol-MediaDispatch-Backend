import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Guard for docs/security/SYSTEM-ROLE-USES.md: the md_system connection (BYPASSRLS) may only be used from the files and
 * in the ways listed there. A new use fails this test until it is reviewed and added to the register.
 */
const ALLOWED: Record<string, string[]> = {
  'billing.ts': ['$queryRaw'],
  'sms.ts': ['$queryRaw', '$executeRaw'],
  'seo.ts': ['$queryRaw'],
};

describe('md_system (BYPASSRLS) usage register: shared growth logic', () => {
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
  it('the raw queries name only their registered tables', () => {
    const tables: Record<string, string[]> = {
      'billing.ts': ['payments'],
      'sms.ts': ['sms_messages', 'consents', 'contacts'],
      'seo.ts': ['seo_keywords', 'seo_sites', 'seo_rankings'],
    };
    for (const [f, allowed] of Object.entries(tables)) {
      const src = readFileSync(join(root, f), 'utf8');
      const sql = [...src.matchAll(/sysDb\.\$(?:queryRaw|executeRaw)(?:<[^`]*?>)?`([^`]*)`/gs)]
        .map((m) => m[1]!)
        .join('\n');
      const named = [...sql.matchAll(/\b(?:FROM|JOIN|UPDATE|INTO)\s+([a-z_]+)/gi)].map((m) =>
        m[1]!.toLowerCase(),
      );
      expect(
        named.filter((t) => !allowed.includes(t)),
        f,
      ).toEqual([]);
    }
  });
});
