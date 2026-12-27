import { AppError, assignableRoles, can, type Role } from '@md/core';
import { withTenant } from '@md/db';
import type { AppContext } from '../context.js';
import { sendInBackground } from '../lib/mailer.js';
import type { TenantScope } from '../http/types.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { audit } from './audit.js';
import { emitEvent } from './settings.js';
import { hashPassword, issueSession, normaliseEmail, type IssuedSession, type RequestMeta } from './auth.js';

const INVITE_DAYS = 7;

export interface Actor {
  userId: string;
  superAdmin: boolean;
  meta: RequestMeta;
}

// ───────────────────────────── Workspaces ─────────────────────────────

export interface WorkspaceInput {
  name: string;
  slug: string;
  type: 'internal' | 'client';
  division?: string | undefined;
  costCentre?: string | undefined;
  clientName?: string | undefined;
  clientEmail?: string | null | undefined;
  clientPhone?: string | null | undefined;
  clientAddress?: string | null | undefined;
  timezone: string;
  locale: 'en' | 'fr';
}

/** Workspaces the caller may see: all of them with a tenant-wide role, otherwise only those with a membership. */
export async function listWorkspaces(ctx: AppContext, scope: TenantScope, userId: string) {
  return withTenant(ctx.db, scope.tenantId, async (tx) => {
    const tenantWide = await tx.membership.count({ where: { userId, workspaceId: null } });
    const where =
      tenantWide > 0 || scope.roles.includes('super_admin')
        ? { deletedAt: null }
        : { deletedAt: null, memberships: { some: { userId } } };
    return tx.workspace.findMany({ where, orderBy: [{ type: 'asc' }, { name: 'asc' }] });
  });
}

export async function createWorkspace(
  ctx: AppContext,
  scope: TenantScope,
  actor: Actor,
  input: WorkspaceInput,
) {
  if (input.type === 'client' && !input.clientName)
    throw new AppError('validation_failed', 'client name', { clientName: 'required' });
  const ws = await withTenant(ctx.db, scope.tenantId, async (tx) => {
    const clash = await tx.workspace.findFirst({ where: { slug: input.slug } });
    if (clash) throw new AppError('conflict', 'slug', { slug: 'taken' });
    return tx.workspace.create({ data: { ...input, tenantId: scope.tenantId, createdBy: actor.userId } });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: scope.tenantId,
    workspaceId: ws.id,
    actorId: actor.userId,
    actorType: 'user',
    action: 'workspace.created',
    entityType: 'workspace',
    entityId: ws.id,
    data: { type: ws.type },
    ...actor.meta,
  });
  return ws;
}

export async function updateWorkspace(
  ctx: AppContext,
  scope: TenantScope,
  actor: Actor,
  id: string,
  patch: Partial<WorkspaceInput>,
) {
  if (patch.type !== undefined && !actor.superAdmin)
    throw new AppError('forbidden', 'only a Super Admin can change the workspace type');
  const ws = await withTenant(ctx.db, scope.tenantId, async (tx) => {
    const cur = await tx.workspace.findFirst({ where: { id, deletedAt: null } });
    if (!cur) throw new AppError('not_found');
    if (
      patch.slug &&
      patch.slug !== cur.slug &&
      (await tx.workspace.findFirst({ where: { slug: patch.slug } }))
    )
      throw new AppError('conflict', 'slug', { slug: 'taken' });
    return tx.workspace.update({ where: { id }, data: patch });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: scope.tenantId,
    workspaceId: id,
    actorId: actor.userId,
    actorType: actor.superAdmin ? 'super_admin' : 'user',
    action: 'workspace.updated',
    entityType: 'workspace',
    entityId: id,
    data: { fields: Object.keys(patch) },
    ...actor.meta,
  });
  return ws;
}

/** Soft delete (Trash, restorable for 30 days). The last remaining workspace cannot be deleted. */
export async function deleteWorkspace(ctx: AppContext, scope: TenantScope, actor: Actor, id: string) {
  await withTenant(ctx.db, scope.tenantId, async (tx) => {
    const live = await tx.workspace.count({ where: { deletedAt: null } });
    const cur = await tx.workspace.findFirst({ where: { id, deletedAt: null } });
    if (!cur) throw new AppError('not_found');
    if (live <= 1) throw new AppError('conflict', 'last workspace', { workspace: 'last_workspace' });
    await tx.workspace.update({ where: { id }, data: { deletedAt: ctx.now() } });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: scope.tenantId,
    workspaceId: id,
    actorId: actor.userId,
    actorType: 'user',
    action: 'workspace.deleted',
    entityType: 'workspace',
    entityId: id,
    ...actor.meta,
  });
}

export async function restoreWorkspace(ctx: AppContext, scope: TenantScope, actor: Actor, id: string) {
  const ws = await withTenant(ctx.db, scope.tenantId, async (tx) => {
    const cur = await tx.workspace.findFirst({ where: { id, deletedAt: { not: null } } });
    if (!cur) throw new AppError('not_found');
    if (cur.deletedAt && ctx.now().getTime() - cur.deletedAt.getTime() > 30 * 86_400_000)
      throw new AppError('conflict', 'restore window passed');
    return tx.workspace.update({ where: { id }, data: { deletedAt: null } });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: scope.tenantId,
    workspaceId: id,
    actorId: actor.userId,
    actorType: 'user',
    action: 'workspace.restored',
    entityType: 'workspace',
    entityId: id,
    ...actor.meta,
  });
  return ws;
}

// ───────────────────────────── Members and invitations ─────────────────────────────

export async function listMembers(ctx: AppContext, scope: TenantScope) {
  const rows = await withTenant(ctx.db, scope.tenantId, (tx) =>
    tx.membership.findMany({
      where: scope.tenantWide
        ? {}
        : { workspaceId: scope.workspaceId ?? '00000000-0000-0000-0000-000000000000' },
      orderBy: { createdAt: 'asc' },
      include: { workspace: { select: { id: true, name: true } } },
    }),
  );
  const users = await ctx.sysDb.user.findMany({
    where: { id: { in: [...new Set(rows.map((r) => r.userId))] } },
    select: { id: true, name: true, email: true, totpEnabledAt: true, lastLoginAt: true },
  });
  const byId = new Map(users.map((u) => [u.id, u]));
  return rows.map((m) => ({
    membershipId: m.id,
    userId: m.userId,
    name: byId.get(m.userId)?.name ?? '',
    email: byId.get(m.userId)?.email ?? '',
    role: m.role as Role,
    workspaceId: m.workspaceId,
    workspaceName: m.workspace?.name ?? null,
    mfaEnabled: Boolean(byId.get(m.userId)?.totpEnabledAt),
    lastLoginAt: byId.get(m.userId)?.lastLoginAt ?? null,
  }));
}

/** Workspace-level admins act only inside their own workspace. */
function assertWithinScope(scope: TenantScope, workspaceId: string | null | undefined) {
  if (scope.tenantWide) return;
  if (!workspaceId || workspaceId !== scope.workspaceId)
    throw new AppError('forbidden', 'outside your workspace');
}

function assertCanAssign(scope: TenantScope, role: Role) {
  if (!assignableRoles(scope.roles).includes(role)) throw new AppError('forbidden', `cannot assign ${role}`);
}

/** Tenant-wide roles (owner) need a tenant-wide grant; workspace roles need a workspace. */
function checkRoleTarget(role: Role, workspaceId: string | null | undefined) {
  if (role === 'tenant_owner' && workspaceId)
    throw new AppError('validation_failed', 'owner is tenant-wide', { workspaceId: 'must_be_empty' });
  if (role === 'client_reviewer' || role === 'super_admin')
    throw new AppError('validation_failed', 'role not assignable', { role: 'invalid' });
}

export async function invite(
  ctx: AppContext,
  scope: TenantScope,
  actor: Actor,
  input: { email: string; role: Role; workspaceId?: string | null | undefined },
) {
  assertCanAssign(scope, input.role);
  checkRoleTarget(input.role, input.workspaceId);
  assertWithinScope(scope, input.workspaceId);
  const email = normaliseEmail(input.email);
  await ctx.limiter.hit('auth:mail', `invite:${scope.tenantId}:${email}`);
  const token = randomToken(32);
  const tenant = await withTenant(ctx.db, scope.tenantId, async (tx) => {
    if (
      input.workspaceId &&
      !(await tx.workspace.findFirst({ where: { id: input.workspaceId, deletedAt: null } }))
    )
      throw new AppError('not_found', 'workspace');
    await tx.invitation.create({
      data: {
        tenantId: scope.tenantId,
        workspaceId: input.workspaceId ?? null,
        email,
        role: input.role,
        tokenHash: sha256(token),
        expiresAt: new Date(ctx.now().getTime() + INVITE_DAYS * 86_400_000),
        createdBy: actor.userId,
      },
    });
    return tx.tenant.findFirstOrThrow({ select: { name: true, defaultLocale: true } });
  });
  const url = `${ctx.config.PUBLIC_WEB_URL}/invite?token=${token}`;
  const fr = tenant.defaultLocale === 'fr';
  // Queued, not awaited: the invitation exists either way and can be re-sent; 3.2 moves this onto the mail queue with retries.
  sendInBackground(
    ctx.mailer,
    {
      to: email,
      template: 'invitation',
      subject: fr
        ? `Invitation à rejoindre ${tenant.name} sur MediaDispatch`
        : `You are invited to ${tenant.name} on MediaDispatch`,
      text: fr
        ? `Vous êtes invité(e) à rejoindre ${tenant.name}. Acceptez avant 7 jours : ${url}`
        : `You have been invited to join ${tenant.name}. Accept within 7 days: ${url}`,
    },
    ctx.log,
  );
  await audit(ctx.sysDb, ctx.log, {
    tenantId: scope.tenantId,
    workspaceId: input.workspaceId ?? null,
    actorId: actor.userId,
    actorType: 'user',
    action: 'member.invited',
    data: { role: input.role, emailHash: sha256(email).slice(0, 16) },
    ...actor.meta,
  });
}

async function findInvitation(ctx: AppContext, token: string) {
  const inv = await ctx.sysDb.invitation.findUnique({ where: { tokenHash: sha256(token) } });
  if (!inv || inv.acceptedAt || inv.revokedAt || inv.expiresAt <= ctx.now())
    throw new AppError('not_found', 'invitation');
  return inv;
}

/** Accepts an invitation for a signed-in user whose email matches it. */
export async function acceptInvitation(ctx: AppContext, userId: string, token: string, meta: RequestMeta) {
  const inv = await findInvitation(ctx, token);
  const user = await ctx.sysDb.user.findUniqueOrThrow({ where: { id: userId } });
  if (user.email !== inv.email) throw new AppError('forbidden', 'invitation is for another email');
  await applyInvitation(ctx, inv.id, userId);
  await audit(ctx.sysDb, ctx.log, {
    tenantId: inv.tenantId,
    actorId: userId,
    actorType: 'user',
    action: 'member.joined',
    data: { role: inv.role },
    ...meta,
  });
  await emitEvent(ctx, inv.tenantId, 'member.joined', {
    userId,
    role: inv.role,
    workspaceId: inv.workspaceId,
  });
  return { tenantId: inv.tenantId };
}

async function applyInvitation(ctx: AppContext, invitationId: string, userId: string) {
  await ctx.sysDb.$transaction(async (tx) => {
    const claimed = await tx.invitation.updateMany({
      where: { id: invitationId, acceptedAt: null },
      data: { acceptedAt: ctx.now() },
    });
    if (claimed.count !== 1) throw new AppError('conflict', 'invitation already used');
    const inv = await tx.invitation.findUniqueOrThrow({ where: { id: invitationId } });
    const exists = await tx.membership.findFirst({
      where: { tenantId: inv.tenantId, userId, workspaceId: inv.workspaceId, role: inv.role },
    });
    if (!exists)
      await tx.membership.create({
        data: {
          tenantId: inv.tenantId,
          userId,
          workspaceId: inv.workspaceId,
          role: inv.role,
          createdBy: inv.createdBy,
        },
      });
  });
}

/** New person accepting an invitation: creates the account (email already proven by the link) and signs in. */
export async function signUpWithInvitation(
  ctx: AppContext,
  token: string,
  name: string,
  password: string,
  locale: 'en' | 'fr',
  meta: RequestMeta,
): Promise<IssuedSession> {
  const inv = await findInvitation(ctx, token);
  if (await ctx.sysDb.user.findUnique({ where: { email: inv.email } }))
    throw new AppError('conflict', 'account exists, sign in to accept');
  const passwordHash = await hashPassword(ctx, password);
  const user = await ctx.sysDb.user.create({
    data: { email: inv.email, name: name.trim(), passwordHash, locale, emailVerifiedAt: ctx.now() },
  });
  await applyInvitation(ctx, inv.id, user.id);
  await audit(ctx.sysDb, ctx.log, {
    tenantId: inv.tenantId,
    actorId: user.id,
    actorType: 'user',
    action: 'member.joined',
    data: { role: inv.role, newAccount: true },
    ...meta,
  });
  await emitEvent(ctx, inv.tenantId, 'member.joined', {
    userId: user.id,
    role: inv.role,
    workspaceId: inv.workspaceId,
  });
  return issueSession(ctx, user, meta, { tenantId: inv.tenantId });
}

export async function listInvitations(ctx: AppContext, scope: TenantScope) {
  return withTenant(ctx.db, scope.tenantId, (tx) =>
    tx.invitation.findMany({
      where: {
        acceptedAt: null,
        revokedAt: null,
        expiresAt: { gt: ctx.now() },
        ...(scope.tenantWide ? {} : { workspaceId: scope.workspaceId ?? null }),
      },
      orderBy: { createdAt: 'desc' },
    }),
  );
}

export async function revokeInvitation(ctx: AppContext, scope: TenantScope, actor: Actor, id: string) {
  const n = await withTenant(ctx.db, scope.tenantId, (tx) =>
    tx.invitation.updateMany({
      where: { id, acceptedAt: null, revokedAt: null },
      data: { revokedAt: ctx.now() },
    }),
  );
  if (n.count === 0) throw new AppError('not_found');
  await audit(ctx.sysDb, ctx.log, {
    tenantId: scope.tenantId,
    actorId: actor.userId,
    actorType: 'user',
    action: 'member.invitation_revoked',
    entityType: 'invitation',
    entityId: id,
    ...actor.meta,
  });
}

async function ownerCount(tx: Parameters<Parameters<typeof withTenant>[2]>[0]) {
  return tx.membership.count({ where: { role: 'tenant_owner', workspaceId: null } });
}

/** Changes a membership's role. Guards: assignable roles only, and at least one Tenant Owner must remain. */
export async function changeRole(
  ctx: AppContext,
  scope: TenantScope,
  actor: Actor,
  membershipId: string,
  role: Role,
) {
  assertCanAssign(scope, role);
  await withTenant(ctx.db, scope.tenantId, async (tx) => {
    const m = await tx.membership.findFirst({ where: { id: membershipId } });
    if (!m) throw new AppError('not_found');
    assertWithinScope(scope, m.workspaceId);
    checkRoleTarget(role, m.workspaceId);
    assertCanAssign(scope, m.role as Role);
    if (m.role === 'tenant_owner' && role !== 'tenant_owner' && (await ownerCount(tx)) <= 1)
      throw new AppError('conflict', 'last owner', { role: 'last_owner' });
    await tx.membership.update({ where: { id: membershipId }, data: { role } });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: scope.tenantId,
    actorId: actor.userId,
    actorType: 'user',
    action: 'member.role_changed',
    entityType: 'membership',
    entityId: membershipId,
    data: { role },
    ...actor.meta,
  });
}

export async function removeMember(ctx: AppContext, scope: TenantScope, actor: Actor, membershipId: string) {
  const removed = await withTenant(ctx.db, scope.tenantId, async (tx) => {
    const m = await tx.membership.findFirst({ where: { id: membershipId } });
    if (!m) throw new AppError('not_found');
    if (m.userId !== actor.userId) {
      assertWithinScope(scope, m.workspaceId);
      assertCanAssign(scope, m.role as Role);
    }
    if (m.role === 'tenant_owner' && m.workspaceId === null && (await ownerCount(tx)) <= 1)
      throw new AppError('conflict', 'last owner', { membership: 'last_owner' });
    await tx.membership.delete({ where: { id: membershipId } });
    const left = await tx.membership.count({ where: { userId: m.userId } });
    return { userId: m.userId, left };
  });
  // Someone with no membership left in this organisation is signed out of it on every device at once (ASVS 5.0 V7.4.2),
  // instead of keeping a session until it expires.
  if (removed.left === 0)
    await ctx.sysDb.session.updateMany({
      where: { userId: removed.userId, tenantId: scope.tenantId, revokedAt: null },
      data: { revokedAt: ctx.now() },
    });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: scope.tenantId,
    actorId: actor.userId,
    actorType: 'user',
    action: 'member.removed',
    entityType: 'membership',
    entityId: membershipId,
    ...actor.meta,
  });
}

/** Ends every session a member holds in this organisation, on every device, keeping their membership (ASVS 5.0 V7.4.5). */
export async function signOutMember(ctx: AppContext, scope: TenantScope, actor: Actor, membershipId: string) {
  const userId = await withTenant(ctx.db, scope.tenantId, async (tx) => {
    const m = await tx.membership.findFirst({ where: { id: membershipId } });
    if (!m) throw new AppError('not_found');
    assertWithinScope(scope, m.workspaceId);
    assertCanAssign(scope, m.role as Role);
    return m.userId;
  });
  const { count } = await ctx.sysDb.session.updateMany({
    where: { userId, tenantId: scope.tenantId, revokedAt: null },
    data: { revokedAt: ctx.now() },
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: scope.tenantId,
    actorId: actor.userId,
    actorType: 'user',
    action: 'member.signed_out',
    entityType: 'membership',
    entityId: membershipId,
    data: { sessions: count },
    ...actor.meta,
  });
}

// ───────────────────────────── Sessions and devices ─────────────────────────────

export async function listSessions(ctx: AppContext, userId: string, currentSessionId: string) {
  const current = await ctx.sysDb.session.findUnique({
    where: { id: currentSessionId },
    select: { familyId: true },
  });
  const rows = await ctx.sysDb.session.findMany({
    where: { userId, revokedAt: null, replacedById: null, expiresAt: { gt: ctx.now() } },
    orderBy: { lastUsedAt: 'desc' },
  });
  return rows.map((s) => ({
    id: s.id,
    deviceName: s.deviceName,
    ip: s.ip,
    lastUsedAt: s.lastUsedAt,
    createdAt: s.createdAt,
    current: s.familyId === current?.familyId,
  }));
}

// ───────────────────────────── Audit log ─────────────────────────────

export async function listAudit(
  ctx: AppContext,
  scope: TenantScope,
  q: { before?: string | undefined; action?: string | undefined; limit: number },
) {
  return withTenant(ctx.db, scope.tenantId, (tx) =>
    tx.auditLog.findMany({
      where: {
        ...(q.action ? { action: { startsWith: q.action } } : {}),
        ...(q.before ? { id: { lt: q.before } } : {}),
        ...(scope.workspaceId && !can(scope.roles, 'tenant:manage')
          ? { workspaceId: scope.workspaceId }
          : {}),
      },
      orderBy: { id: 'desc' },
      take: q.limit,
    }),
  );
}
