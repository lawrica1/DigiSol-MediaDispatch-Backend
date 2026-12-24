import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Guard for docs/security/SYSTEM-ROLE-USES.md: the md_system connection (BYPASSRLS) may only be used from the files and for the
 * tables listed there. A new use fails this test until it is reviewed and added to the register.
 */
const ALLOWED: Record<string, string[]> = {
  'services/auth.ts': [
    '$transaction',
    'authToken',
    'membership',
    'recoveryCode',
    'session',
    'user',
    'webauthnCredential',
  ],
  'services/webauthn.ts': ['session', 'user', 'webauthnCredential'],
  'services/oauth.ts': ['oAuthIdentity', 'user'],
  'routes/auth.ts': ['user'],
  'services/team.ts': ['$transaction', 'invitation', 'session', 'user'],
  'services/audit.ts': ['auditLog'],
  'services/approvals.ts': ['approvalStep'],
  'http/middleware/core.ts': ['impersonation', 'session'],
  'http/middleware/admin.ts': ['apiKey', 'membership', 'tenant'],
  'services/security.ts': ['auditLog', 'membership', 'tenant', 'user'],
  'services/admin.ts': [
    '$queryRaw',
    '$transaction',
    'creditPack',
    'featureFlag',
    'impersonation',
    'plan',
    'platformCredential',
    'session',
    'supportMessage',
    'supportTicket',
    'tenant',
    'user',
  ],
  'routes/team.ts': ['$queryRaw', 'membership', 'tenant', 'user'],
  'routes/webhooks.ts': ['$queryRaw'],
  'server.ts': ['$disconnect', 'platformCredential'],
};

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') && !p.endsWith('.test.ts') ? [p] : [];
  });
}

describe('md_system (BYPASSRLS) usage register', () => {
  const root = join(import.meta.dirname, '..');
  const uses = new Map<string, Set<string>>();
  for (const f of files(root)) {
    const rel = relative(root, f).replaceAll('\\', '/');
    if (rel.startsWith('testing/') || rel === 'openapi/export.ts' || rel === 'context.ts') continue;
    for (const m of readFileSync(f, 'utf8').matchAll(/sysDb\.(\$?\w+)/g)) {
      if (!uses.has(rel)) uses.set(rel, new Set());
      uses.get(rel)!.add(m[1]!);
    }
  }
  it('only registered files use the system connection', () => {
    expect([...uses.keys()].filter((f) => !ALLOWED[f])).toEqual([]);
  });
  it('each file touches only its registered tables', () => {
    const extra = [...uses].flatMap(([f, s]) =>
      [...s].filter((t) => !ALLOWED[f]!.includes(t)).map((t) => `${f}: ${t}`),
    );
    expect(extra).toEqual([]);
  });
});
