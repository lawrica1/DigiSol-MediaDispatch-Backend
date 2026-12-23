/**
 * Feature flags: a platform-wide row (tenant_id NULL) with an optional per-organisation override. Rollout below
 * 100 % picks organisations by a stable hash of flag key and organisation, so the same ones stay in as it grows.
 */
import { createHash } from 'node:crypto';

export interface FlagRow {
  key: string;
  tenantId: string | null;
  enabled: boolean;
  rollout: number;
}

export function bucket(key: string, tenantId: string): number {
  return createHash('sha256').update(`${key}:${tenantId}`).digest().readUInt32BE(0) % 100;
}

/** Decides one flag for one organisation from its rows (global and override). Unknown flags are off. */
export function flagOn(rows: readonly FlagRow[], key: string, tenantId: string): boolean {
  const own = rows.find((r) => r.key === key && r.tenantId === tenantId);
  if (own) return own.enabled;
  const global = rows.find((r) => r.key === key && r.tenantId === null);
  if (!global?.enabled) return false;
  return bucket(key, tenantId) < Math.max(0, Math.min(100, global.rollout));
}

/** All flags that are on for an organisation. */
export function flagsFor(rows: readonly FlagRow[], tenantId: string): string[] {
  return [...new Set(rows.map((r) => r.key))].filter((k) => flagOn(rows, k, tenantId)).sort();
}

export const FLAG_KEY_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/;
