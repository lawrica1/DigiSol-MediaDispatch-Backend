/** Shared pieces for the 3.4 services (campaigns, calendar, approvals, inbox, analytics, notifications, clients). */
import { AppError, can, ROLES, ROLE_PERMISSIONS, type Permission, type Role } from '@md/core';
import { withTenant } from '@md/db';
import type { AppContext } from '../context.js';
import type { Actor } from './channels.js';

/** A workspace actor with the roles resolved for this workspace (for checks inside services). */
export interface EActor extends Actor {
  roles: Role[];
  /** Set when the request uses an API key or personal token: only these permissions apply. */
  keyScopes?: ReadonlySet<Permission> | undefined;
  /** An organisation key has no person behind it, so its scopes alone decide (same rule as requirePermission). */
  keyOnly?: boolean | undefined;
}

/** The same decision as the requirePermission middleware, for checks made inside services. */
export function allowed(a: EActor, p: Permission): boolean {
  if (a.keyScopes) return a.keyScopes.has(p) && (a.keyOnly === true || can(a.roles, p));
  return can(a.roles, p);
}

export function must(a: EActor, p: Permission) {
  if (!allowed(a, p)) throw new AppError('forbidden', `missing ${p}`);
}

/** The most senior role name, for workflow steps decided by role. */
export function topRole(roles: readonly Role[]): string {
  const order: Role[] = [
    'super_admin',
    'tenant_owner',
    'workspace_admin',
    'marketing_manager',
    'community_manager',
    'content_creator',
    'analyst',
    'client_reviewer',
  ];
  return order.find((o) => roles.includes(o)) ?? 'client_reviewer';
}

export const big = (v: bigint | number | null | undefined) => (v === null || v === undefined ? 0 : Number(v));

/** Date-only (YYYY-MM-DD) → UTC midnight Date for @db.Date columns. */
export const dateOnly = (s: string) => new Date(`${s}T00:00:00Z`);
export const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** Clamp a reporting window: default last 28 days, at most 366 days. */
export function window(
  from?: string,
  to?: string,
  now = new Date(),
): { from: string; to: string; days: number } {
  const end = to ? dateOnly(to) : dateOnly(isoDay(now));
  let start = from ? dateOnly(from) : new Date(end.getTime() - 27 * 86_400_000);
  if (start > end) throw new AppError('validation_failed', 'from after to', { from: 'after_to' });
  if (end.getTime() - start.getTime() > 365 * 86_400_000) start = new Date(end.getTime() - 365 * 86_400_000);
  return {
    from: isoDay(start),
    to: isoDay(end),
    days: Math.round((end.getTime() - start.getTime()) / 86_400_000) + 1,
  };
}

/** Everyone in the workspace (or tenant-wide) who holds a permission, for notifications. */
export async function membersWith(
  ctx: Pick<AppContext, 'db'>,
  tenantId: string,
  workspaceId: string | null,
  perm: Permission,
  except?: string,
): Promise<string[]> {
  const roles = ROLES.filter((r) => r !== 'super_admin' && ROLE_PERMISSIONS[r].has(perm));
  const rows = await withTenant(ctx.db, tenantId, (tx) =>
    tx.membership.findMany({
      where: {
        tenantId,
        role: { in: roles },
        ...(workspaceId ? { OR: [{ workspaceId }, { workspaceId: null }] } : {}),
      },
      select: { userId: true },
    }),
  );
  return [...new Set(rows.map((m) => m.userId))].filter((u) => u !== except);
}

/** Names of people in this tenant (members only, read under RLS through memberships). */
export async function memberNames(
  ctx: Pick<AppContext, 'db'>,
  tenantId: string,
  ids: (string | null | undefined)[],
): Promise<Map<string, string>> {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  if (!want.length) return new Map();
  const users = await withTenant(ctx.db, tenantId, async (tx) => {
    const m = await tx.membership.findMany({
      where: { tenantId, userId: { in: want } },
      select: { userId: true },
    });
    const ok = [...new Set(m.map((x) => x.userId))];
    return ok.length ? tx.user.findMany({ where: { id: { in: ok } }, select: { id: true, name: true } }) : [];
  });
  return new Map(users.map((u) => [u.id, u.name]));
}
