import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Guard for the worker section of docs/security/SYSTEM-ROLE-USES.md: md_system (BYPASSRLS) may only be used from
 * these files, with these calls. Publishing itself must run under withTenant() on md_app.
 */
const ALLOWED: Record<string, string[]> = {
  'maintenance.ts': ['$queryRaw'],
  'webhooks.ts': ['$executeRaw', '$queryRaw'],
  'main.ts': ['$disconnect', 'auditLog', 'platformCredential'],
  'admin.ts': ['dataRequest', 'webhookDelivery'],
  'engage-scan.ts': ['$queryRaw'],
};

describe('worker md_system usage register', () => {
  const root = join(import.meta.dirname);
  const uses = new Map<string, Set<string>>();
  for (const f of readdirSync(root).filter((x) => x.endsWith('.ts') && !x.endsWith('.test.ts'))) {
    for (const m of readFileSync(join(root, f), 'utf8').matchAll(/sysDb\.(\$?\w+)/g)) {
      if (!uses.has(f)) uses.set(f, new Set());
      uses.get(f)!.add(m[1]!);
    }
  }
  it('only registered files use the system connection, with registered calls', () => {
    for (const [f, calls] of uses) {
      expect(ALLOWED[f], f).toBeDefined();
      expect(
        [...calls].filter((c) => !ALLOWED[f]!.includes(c)),
        f,
      ).toEqual([]);
    }
  });
  it('the executor never receives the system connection', () => {
    const main = readFileSync(join(root, 'main.ts'), 'utf8');
    expect(main).toMatch(/runPublishJob\(\s*\{\s*db,\s*keys/);
    expect(main).not.toMatch(/runPublishJob\(\s*\{[^}]*sysDb/);
  });
});
