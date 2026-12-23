/**
 * Security & Audit (3.6): sign-in activity, threat events, organisation API keys, data export and deletion.
 * Sign-in and threat views read the append-only audit log; nothing here keeps a second copy of those events.
 */
import { AppError, can, type Permission } from '@md/core';
import { withTenant } from '@md/db';
import { coolingOffEnd, dueDate, generateKey, isKeyScope } from '@md/admin';
import type { AppContext } from '../context.js';
import type { TenantScope } from '../http/types.js';
import type { RequestMeta } from './auth.js';
import { audit } from './audit.js';

export interface SecActor {
  userId: string;
  scope: TenantScope;
  meta: RequestMeta;
}

export const LOGIN_ACTIONS = [
  'auth.login',
  'auth.login_failed',
  'auth.locked',
  'auth.mfa_verified',
  'auth.mfa_failed',
  'auth.logout',
  'auth.password_changed',
  'auth.password_reset',
  'auth.recovery_code_used',
  'auth.switch_tenant',
] as const;
export const THREAT_ACTIONS = [
  'threat.rate_limited',
  'threat.bot_check_failed',
  'threat.csrf_failed',
  'threat.forbidden',
  'auth.locked',
  'auth.refresh_reuse_detected',
  'auth.recovery_code_used',
] as const;

const FAILED = new Set(['auth.login_failed', 'auth.locked', 'auth.mfa_failed']);

/**
 * Sign-in events of the organisation's people. Failed attempts are recorded before an organisation is known,
 * so they are matched by person through md_system, limited to current members (registered use).
 */
export async function listLogins(
  ctx: AppContext,
  scope: TenantScope,
  q: { before?: string | undefined; result: 'all' | 'ok' | 'failed'; limit: number },
) {
  const members = await ctx.sysDb.membership.findMany({
    where: { tenantId: scope.tenantId },
    select: { userId: true },
  });
  const ids = [...new Set(members.map((m) => m.userId))];
  const actions =
    q.result === 'all'
      ? [...LOGIN_ACTIONS]
      : LOGIN_ACTIONS.filter((a) => FAILED.has(a) === (q.result === 'failed'));
  const rows = await ctx.sysDb.auditLog.findMany({
    where: {
      action: { in: actions },
      OR: [{ tenantId: scope.tenantId }, { tenantId: null, actorId: { in: ids } }],
      ...(q.before ? { id: { lt: q.before } } : {}),
    },
    orderBy: { id: 'desc' },
    take: q.limit,
  });
  const users = await ctx.sysDb.user.findMany({
    where: { id: { in: [...new Set(rows.flatMap((r) => (r.actorId ? [r.actorId] : [])))] } },
    select: { id: true, name: true, email: true },
  });
  const byId = new Map(users.map((u) => [u.id, u]));
  return rows.map((r) => {
    const d = (r.data ?? {}) as Record<string, unknown>;
    return {
      id: r.id,
      action: r.action,
      ok: !FAILED.has(r.action),
      person: r.actorId ? (byId.get(r.actorId)?.name ?? null) : null,
      email: r.actorId ? (byId.get(r.actorId)?.email ?? null) : null,
      method: typeof d.method === 'string' ? d.method : null,
      ip: r.ip,
      device: r.userAgent ? deviceOf(r.userAgent) : null,
      createdAt: r.createdAt,
    };
  });
}

export function deviceOf(ua: string): string {
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /Android/.test(ua)
      ? 'Android'
      : /iPhone|iPad/.test(ua)
        ? 'iOS'
        : /Mac OS/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : 'Other';
  const br = /Tauri|MediaDispatch-Desktop/.test(ua)
    ? 'Desktop app'
    : /Edg\//.test(ua)
      ? 'Edge'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : 'Other';
  return `${br} · ${os}`;
}

export async function listThreats(
  ctx: AppContext,
  scope: TenantScope,
  q: { before?: string | undefined; limit: number },
) {
  const members = await ctx.sysDb.membership.findMany({
    where: { tenantId: scope.tenantId },
    select: { userId: true },
  });
  const rows = await ctx.sysDb.auditLog.findMany({
    where: {
      action: { in: [...THREAT_ACTIONS] },
      OR: [{ tenantId: scope.tenantId }, { tenantId: null, actorId: { in: members.map((m) => m.userId) } }],
      ...(q.before ? { id: { lt: q.before } } : {}),
    },
    orderBy: { id: 'desc' },
    take: q.limit,
  });
  return rows.map((r) => {
    const d = (r.data ?? {}) as Record<string, unknown>;
    return {
      id: r.id,
      kind: r.action.replace(/^(threat|auth)\./, ''),
      ip: r.ip,
      path: typeof d.path === 'string' ? d.path : null,
      actorId: r.actorId,
      count: typeof d.count === 'number' ? d.count : 1,
      createdAt: r.createdAt,
    };
  });
}

// ───────────────────────────── API keys ─────────────────────────────

/** Scopes must be key scopes the creator holds themselves (a key never grants more than its maker has). */
export function checkScopes(scopes: string[], roles: TenantScope['roles']): Permission[] {
  const bad = scopes.filter((s) => !isKeyScope(s) || !can(roles, s as Permission));
  if (bad.length || !scopes.length)
    throw new AppError('validation_failed', 'scopes', { scopes: bad.length ? 'not_allowed' : 'required' });
  return [...new Set(scopes)] as Permission[];
}

const keyOut = (k: {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  workspaceId: string | null;
  lastUsedAt: Date | null;
  lastUsedIp: string | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
  createdBy: string | null;
}) => ({
  id: k.id,
  name: k.name,
  prefix: k.prefix,
  scopes: k.scopes,
  workspaceId: k.workspaceId,
  lastUsedAt: k.lastUsedAt,
  lastUsedIp: k.lastUsedIp,
  expiresAt: k.expiresAt,
  revokedAt: k.revokedAt,
  createdAt: k.createdAt,
  createdBy: k.createdBy,
});

export async function listKeys(
  ctx: AppContext,
  scope: TenantScope,
  kind: 'org' | 'personal',
  userId?: string,
) {
  const rows = await withTenant(ctx.db, scope.tenantId, (tx) =>
    tx.apiKey.findMany({
      where: { kind, ...(userId ? { userId } : {}) },
      orderBy: { createdAt: 'desc' },
    }),
  );
  return rows.map(keyOut);
}

export async function createKey(
  ctx: AppContext,
  a: SecActor,
  kind: 'org' | 'personal',
  input: {
    name: string;
    scopes: string[];
    workspaceId?: string | undefined;
    expiresInDays?: number | undefined;
  },
) {
  const scopes = checkScopes(input.scopes, a.scope.roles);
  if (kind === 'personal' && !input.expiresInDays)
    throw new AppError('validation_failed', 'expiry', { expiresInDays: 'required' });
  const k = generateKey(kind);
  const expiresAt = input.expiresInDays
    ? new Date(ctx.now().getTime() + input.expiresInDays * 86_400_000)
    : null;
  const row = await withTenant(ctx.db, a.scope.tenantId, async (tx) => {
    if (input.workspaceId) {
      const ws = await tx.workspace.findFirst({
        where: { id: input.workspaceId, deletedAt: null },
        select: { id: true },
      });
      if (!ws) throw new AppError('validation_failed', 'workspace', { workspaceId: 'not_found' });
    }
    const count = await tx.apiKey.count({
      where: { kind, revokedAt: null, ...(kind === 'personal' ? { userId: a.userId } : {}) },
    });
    if (count >= (kind === 'org' ? 50 : 10)) throw new AppError('conflict', 'too many active keys');
    return tx.apiKey.create({
      data: {
        tenantId: a.scope.tenantId,
        workspaceId: input.workspaceId ?? null,
        name: input.name,
        prefix: k.prefix,
        keyHash: k.hash,
        scopes,
        kind,
        userId: kind === 'personal' ? a.userId : null,
        expiresAt,
        createdBy: a.userId,
      },
    });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.scope.tenantId,
    actorId: a.userId,
    actorType: 'user',
    action: kind === 'org' ? 'apikey.created' : 'token.created',
    entityType: 'api_key',
    entityId: row.id,
    data: { name: input.name, prefix: k.prefix, scopes, expiresAt },
    ...a.meta,
  });
  return { ...keyOut(row), secret: k.secret };
}

export async function revokeKey(ctx: AppContext, a: SecActor, id: string, kind: 'org' | 'personal') {
  const done = await withTenant(ctx.db, a.scope.tenantId, (tx) =>
    tx.apiKey.updateMany({
      where: { id, kind, revokedAt: null, ...(kind === 'personal' ? { userId: a.userId } : {}) },
      data: { revokedAt: ctx.now() },
    }),
  );
  if (!done.count) throw new AppError('not_found');
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.scope.tenantId,
    actorId: a.userId,
    actorType: 'user',
    action: kind === 'org' ? 'apikey.revoked' : 'token.revoked',
    entityType: 'api_key',
    entityId: id,
    ...a.meta,
  });
}

// ───────────────────────────── Data export and deletion ─────────────────────────────

export interface DataRequestInput {
  kind: 'export' | 'deletion';
  subjectType: 'user' | 'contact' | 'tenant';
  subjectId?: string | undefined;
  reason: string;
  /** organisation deletion only: the organisation's name typed exactly */
  confirmName?: string | undefined;
}

const reqOut = (r: {
  id: string;
  kind: string;
  subjectType: string;
  subjectId: string | null;
  subjectLabel: string;
  status: string;
  reason: string;
  requestedBy: string;
  dueAt: Date;
  notBefore: Date | null;
  resultExpiresAt: Date | null;
  summary: unknown;
  certificateSha256: string | null;
  certificateKey: string | null;
  resultKey: string | null;
  error: string | null;
  completedAt: Date | null;
  createdAt: Date;
}) => ({
  id: r.id,
  kind: r.kind,
  subjectType: r.subjectType,
  subjectId: r.subjectId,
  subjectLabel: r.subjectLabel,
  status: r.status,
  reason: r.reason,
  requestedBy: r.requestedBy,
  dueAt: r.dueAt,
  notBefore: r.notBefore,
  resultExpiresAt: r.resultExpiresAt,
  summary: r.summary,
  certificateSha256: r.certificateSha256,
  hasCertificate: !!r.certificateKey,
  hasDownload: !!r.resultKey,
  error: r.error,
  completedAt: r.completedAt,
  createdAt: r.createdAt,
});

export async function listDataRequests(ctx: AppContext, scope: TenantScope) {
  const rows = await withTenant(ctx.db, scope.tenantId, (tx) =>
    tx.dataRequest.findMany({ orderBy: { createdAt: 'desc' }, take: 200 }),
  );
  return rows.map(reqOut);
}

export async function createDataRequest(ctx: AppContext, a: SecActor, input: DataRequestInput) {
  const need: Permission = input.kind === 'export' ? 'data:export' : 'data:delete';
  if (!can(a.scope.roles, need)) throw new AppError('forbidden', `missing ${need}`);
  if (input.subjectType === 'tenant' && input.kind === 'deletion' && !a.scope.roles.includes('tenant_owner'))
    throw new AppError('forbidden', 'only the organisation owner can delete the organisation');
  if (input.subjectType !== 'tenant' && !input.subjectId)
    throw new AppError('validation_failed', 'subject', { subjectId: 'required' });
  const now = ctx.now();
  const { row, label } = await withTenant(ctx.db, a.scope.tenantId, async (tx) => {
    let label: string;
    if (input.subjectType === 'user') {
      const m = await tx.membership.findFirst({
        where: { userId: input.subjectId! },
        select: { userId: true },
      });
      if (!m) throw new AppError('validation_failed', 'subject', { subjectId: 'not_found' });
      const u = await ctx.sysDb.user.findUniqueOrThrow({
        where: { id: m.userId },
        select: { name: true, email: true },
      });
      if (input.kind === 'deletion' && input.subjectId === a.userId && a.scope.roles.includes('tenant_owner'))
        throw new AppError(
          'conflict',
          'the owner cannot delete themselves; transfer ownership or delete the organisation',
        );
      label = `${u.name} <${u.email}>`;
    } else if (input.subjectType === 'contact') {
      const c = await tx.contact.findFirst({
        where: { id: input.subjectId! },
        select: { name: true, phoneE164: true, email: true },
      });
      if (!c) throw new AppError('validation_failed', 'subject', { subjectId: 'not_found' });
      label = [c.name, c.phoneE164 ?? c.email].filter(Boolean).join(' · ') || 'Contact';
    } else {
      const t = await ctx.sysDb.tenant.findUniqueOrThrow({
        where: { id: a.scope.tenantId },
        select: { name: true, isPlatformOwner: true },
      });
      if (input.kind === 'deletion' && t.isPlatformOwner)
        throw new AppError('conflict', 'the platform owner organisation cannot be deleted');
      if (input.kind === 'deletion' && input.confirmName?.trim() !== t.name)
        throw new AppError('validation_failed', 'confirm', { confirmName: 'mismatch' });
      label = t.name;
    }
    const tenantDeletion = input.subjectType === 'tenant' && input.kind === 'deletion';
    try {
      const row = await tx.dataRequest.create({
        data: {
          tenantId: a.scope.tenantId,
          kind: input.kind,
          subjectType: input.subjectType,
          subjectId: input.subjectType === 'tenant' ? null : input.subjectId!,
          subjectLabel: label,
          status: tenantDeletion ? 'cooling_off' : 'pending',
          reason: input.reason,
          requestedBy: a.userId,
          dueAt: dueDate(input.kind, now),
          notBefore: tenantDeletion ? coolingOffEnd(now) : null,
        },
      });
      return { row, label };
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002')
        throw new AppError('conflict', 'a request for this subject is already open');
      throw e;
    }
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.scope.tenantId,
    actorId: a.userId,
    actorType: 'user',
    action: `data.${input.kind}_requested`,
    entityType: 'data_request',
    entityId: row.id,
    data: { subjectType: input.subjectType, subject: label },
    ...a.meta,
  });
  const delay = row.notBefore ? row.notBefore.getTime() - now.getTime() : 0;
  await ctx.queues.admin.add(
    'data-request',
    { task: 'data-request', tenantId: a.scope.tenantId, requestId: row.id },
    { jobId: `dr-${row.id}`, delay },
  );
  return reqOut(row);
}

export async function cancelDataRequest(ctx: AppContext, a: SecActor, id: string) {
  const r = await withTenant(ctx.db, a.scope.tenantId, async (tx) => {
    const r = await tx.dataRequest.findUnique({ where: { id } });
    if (!r) throw new AppError('not_found');
    if (!['pending', 'cooling_off'].includes(r.status)) throw new AppError('conflict', 'already started');
    if (r.requestedBy !== a.userId && !a.scope.roles.includes('tenant_owner'))
      throw new AppError('forbidden');
    return tx.dataRequest.update({ where: { id }, data: { status: 'cancelled', completedAt: ctx.now() } });
  });
  await ctx.queues.admin.remove(`dr-${id}`).catch(() => undefined);
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.scope.tenantId,
    actorId: a.userId,
    actorType: 'user',
    action: 'data.request_cancelled',
    entityType: 'data_request',
    entityId: id,
    ...a.meta,
  });
  return reqOut(r);
}

/** A 5-minute link to an export zip (until it expires) or a deletion certificate. */
export async function dataRequestFile(
  ctx: AppContext,
  a: SecActor,
  id: string,
  file: 'export' | 'certificate',
) {
  const r = await withTenant(ctx.db, a.scope.tenantId, (tx) => tx.dataRequest.findUnique({ where: { id } }));
  if (!r) throw new AppError('not_found');
  const key = file === 'export' ? r.resultKey : r.certificateKey;
  if (!key) throw new AppError('not_found');
  if (file === 'export' && (!r.resultExpiresAt || r.resultExpiresAt <= ctx.now()))
    throw new AppError('not_found', 'expired');
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.scope.tenantId,
    actorId: a.userId,
    actorType: 'user',
    action: file === 'export' ? 'data.export_downloaded' : 'data.certificate_downloaded',
    entityType: 'data_request',
    entityId: id,
    ...a.meta,
  });
  const name = file === 'export' ? `mediadispatch-export-${id}.zip` : `deletion-certificate-${id}.pdf`;
  return { url: await ctx.storage.presignGet(key, { expiresS: 300, filename: name }) };
}
