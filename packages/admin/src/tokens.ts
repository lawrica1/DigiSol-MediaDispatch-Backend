/**
 * Organisation API keys (mdk_) and personal access tokens (mdp_). A key is shown once at creation; the database
 * keeps its public prefix (for lookup and display) and a SHA-256 of the whole key. 32 random bytes make a stored
 * hash safe without a slow KDF, and lookups by prefix keep comparison constant-time on the hash.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { PERMISSIONS, type Permission } from '@md/core';

export type KeyKind = 'org' | 'personal';

const KIND_PREFIX: Record<KeyKind, string> = { org: 'mdk', personal: 'mdp' };
const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'; // no look-alikes (l, o, 0, 1)
const KEY_RE = /^(mdk|mdp)_([a-z2-9]{12})_([A-Za-z0-9_-]{43})$/;

/**
 * Permissions a key may carry. Left out on purpose: anything that changes who can do what (people, roles, keys,
 * security settings), money movement, organisation-wide export or deletion, AI provider keys, connecting channels
 * (needs a person at the platform's consent screen) and everything platform-wide.
 */
const NOT_FOR_KEYS: ReadonlySet<Permission> = new Set<Permission>([
  'platform:admin',
  'tenant:manage',
  'billing:manage',
  'client:manage',
  'member:invite',
  'member:manage',
  'security:manage',
  'apikey:manage',
  'channel:connect',
  'ai:keys_manage',
  'data:export',
  'data:delete',
  'workspace:create',
  'workspace:manage',
]);
export const KEY_SCOPES: readonly Permission[] = PERMISSIONS.filter((p) => !NOT_FOR_KEYS.has(p));
export const isKeyScope = (p: string): p is Permission => (KEY_SCOPES as readonly string[]).includes(p);

export interface NewKey {
  /** the full key, returned to the person once and never stored */
  secret: string;
  /** public part kept for lookup and display, e.g. "mdk_7hq2m9xk4c3a" */
  prefix: string;
  /** hex SHA-256 of the full key */
  hash: string;
}

export const hashKey = (secret: string): string => createHash('sha256').update(secret, 'utf8').digest('hex');

export function generateKey(kind: KeyKind, rand: (n: number) => Buffer = randomBytes): NewKey {
  const idBytes = rand(12);
  let id = '';
  for (const b of idBytes) id += ALPHABET[b % ALPHABET.length];
  const prefix = `${KIND_PREFIX[kind]}_${id}`;
  const secret = `${prefix}_${rand(32).toString('base64url')}`;
  return { secret, prefix, hash: hashKey(secret) };
}

/** Splits a presented key, or returns null when it does not look like one of ours. */
export function parseKey(raw: string): { kind: KeyKind; prefix: string } | null {
  const m = KEY_RE.exec(raw);
  if (!m) return null;
  return { kind: m[1] === 'mdk' ? 'org' : 'personal', prefix: `${m[1]}_${m[2]}` };
}

/** Constant-time comparison of a presented key with the stored hash. */
export function keyMatches(raw: string, storedHash: string): boolean {
  const a = Buffer.from(hashKey(raw), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export const looksLikeKey = (raw: string): boolean => raw.startsWith('mdk_') || raw.startsWith('mdp_');
