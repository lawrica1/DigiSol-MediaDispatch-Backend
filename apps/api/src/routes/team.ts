import { Router, type Request } from 'express';
import { z } from 'zod';
import { ROLES, type Role } from '@md/core';
import { AppError } from '@md/core';
import type { AppContext } from '../context.js';
import { authenticate, meta, requireMfa, requirePermission, tenantScope } from '../http/middleware/core.js';
import { setSessionCookies } from '../http/cookies.js';
import { route } from '../openapi/route.js';
import * as team from '../services/team.js';
import { validTimezone } from '../services/settings.js';
import { revokeFamilyOf, rolesInTenant } from '../services/auth.js';

const Id = z.object({ id: z.uuid() });
const AssignableRole = z.enum(
  ROLES.filter((r) => r !== 'super_admin' && r !== 'client_reviewer') as [Role, ...Role[]],
);

const WorkspaceOut = z
  .object({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
    type: z.enum(['internal', 'client']),
    division: z.string().nullable(),
    costCentre: z.string().nullable(),
    clientName: z.string().nullable(),
    clientEmail: z.string().nullable(),
    clientPhone: z.string().nullable(),
    clientAddress: z.string().nullable(),
    timezone: z.string(),
    locale: z.string(),
    deletedAt: z.date().nullable(),
  })
  .openapi('Workspace');

const WorkspaceIn = z.object({
  name: z.string().trim().min(2).max(120),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/),
  type: z.enum(['internal', 'client']),
  division: z.string().max(60).optional(),
  costCentre: z.string().max(30).optional(),
  clientName: z.string().max(160).optional(),
  // client contact (Clients › Client Accounts); null clears
  clientEmail: z.string().trim().pipe(z.email().max(254)).nullable().optional(),
  clientPhone: z
    .string()
    .trim()
    .regex(/^\+?[0-9 ()./-]{6,30}$/)
    .nullable()
    .optional(),
  clientAddress: z.string().trim().max(500).nullable().optional(),
  timezone: z.string().max(60).default('Africa/Douala'),
  locale: z.enum(['en', 'fr']).default('en'),
});

export function teamRouter(ctx: AppContext): Router {
  const r = Router();
  const P = '/api';
  const base = [authenticate(ctx), requireMfa()];
  const scoped = [...base, tenantScope(ctx)];
  const actor = (req: Request): team.Actor => ({
    userId: req.auth!.sub,
    superAdmin: req.auth!.sa,
    meta: meta(req),
  });

  route(r, P, {
    method: 'get',
    path: '/me',
    summary: 'The signed-in user, their organisations and roles in the active one',
    tags: ['Me'],
    middleware: [authenticate(ctx)],
    response: z
      .object({
        id: z.string(),
        email: z.string(),
        name: z.string(),
        locale: z.string(),
        mfaEnabled: z.boolean(),
        mfaVerified: z.boolean(),
        superAdmin: z.boolean(),
        /** session verified with a hardware security key (needed for the Super Admin console) */
        hardwareKey: z.boolean(),
        timezone: z.string(),
        dateFormat: z.enum(['dmy', 'mdy', 'ymd']),
        impersonation: z.object({ tenantName: z.string(), expiresAt: z.date() }).nullable(),
        activeTenantId: z.string().nullable(),
        roles: z.array(z.string()),
        tenants: z.array(
          z.object({ id: z.string(), name: z.string(), slug: z.string(), isPlatformOwner: z.boolean() }),
        ),
      })
      .openapi('Me'),
    handler: async (_i, req) => {
      const u = await ctx.sysDb.user.findUniqueOrThrow({ where: { id: req.auth!.sub } });
      const ms = await ctx.sysDb.membership.findMany({
        where: { userId: u.id, tenant: { deletedAt: null } },
        select: { tenant: true },
      });
      const tenants = [...new Map(ms.map((m) => [m.tenant.id, m.tenant])).values()];
      const imp = req.auth!.imp;
      let impersonation: { tenantName: string; expiresAt: Date } | null = null;
      if (imp && req.auth!.tid) {
        const t = await ctx.sysDb.tenant.findUniqueOrThrow({ where: { id: req.auth!.tid } });
        if (!tenants.some((x) => x.id === t.id)) tenants.push(t);
        impersonation = { tenantName: t.name, expiresAt: imp.expiresAt };
      }
      return {
        id: u.id,
        email: u.email,
        name: u.name,
        locale: u.locale,
        mfaEnabled: Boolean(u.totpEnabledAt),
        mfaVerified: req.auth!.mfa,
        superAdmin: u.isSuperAdmin,
        hardwareKey: Boolean(req.auth!.hk),
        timezone: u.timezone,
        dateFormat: u.dateFormat as 'dmy' | 'mdy' | 'ymd',
        impersonation,
        activeTenantId: req.auth!.tid ?? null,
        roles: imp ? ['super_admin'] : req.auth!.tid ? await rolesInTenant(ctx, u.id, req.auth!.tid) : [],
        tenants: tenants.map((t) => ({
          id: t.id,
          name: t.name,
          slug: t.slug,
          isPlatformOwner: t.isPlatformOwner,
        })),
      };
    },
  });

  route(r, P, {
    method: 'patch',
    path: '/me',
    summary: 'Update profile name, language, time zone and date format',
    tags: ['Me'],
    middleware: base,
    body: z.object({
      name: z.string().trim().min(1).max(120).optional(),
      locale: z.enum(['en', 'fr']).optional(),
      timezone: z.string().max(60).refine(validTimezone, 'invalid time zone').optional(),
      dateFormat: z.enum(['dmy', 'mdy', 'ymd']).optional(),
      phoneE164: z
        .string()
        .regex(/^\+[1-9]\d{6,14}$/)
        .nullable()
        .optional(),
    }),
    handler: async ({ body }, req) => {
      if (req.auth!.via === 'api_key' || req.auth!.imp) throw new AppError('read_only');
      await ctx.sysDb.user.update({ where: { id: req.auth!.sub }, data: body });
    },
  });

  // Workspaces
  route(r, P, {
    method: 'get',
    path: '/workspaces',
    summary: 'Workspaces visible to the caller',
    tags: ['Workspaces'],
    middleware: [...base, tenantScope(ctx, { anyWorkspace: true }), requirePermission('workspace:view')],
    response: z.array(WorkspaceOut),
    handler: async (_i, req) => team.listWorkspaces(ctx, req.scope!, req.auth!.sub),
  });
  route(r, P, {
    method: 'post',
    path: '/workspaces',
    summary: 'Create a workspace (Internal or Client)',
    tags: ['Workspaces'],
    middleware: [...scoped, requirePermission('workspace:create')],
    body: WorkspaceIn,
    response: WorkspaceOut,
    status: 201,
    handler: async ({ body }, req) => team.createWorkspace(ctx, req.scope!, actor(req), body),
  });
  route(r, P, {
    method: 'patch',
    path: '/workspaces/:id',
    summary: 'Update a workspace (type: Super Admin only)',
    tags: ['Workspaces'],
    middleware: [...scoped, requirePermission('workspace:manage')],
    params: Id,
    body: WorkspaceIn.partial(),
    response: WorkspaceOut,
    handler: async ({ params, body }, req) =>
      team.updateWorkspace(ctx, req.scope!, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'delete',
    path: '/workspaces/:id',
    summary: 'Move a workspace to Trash (restorable for 30 days)',
    tags: ['Workspaces'],
    middleware: [...scoped, requirePermission('workspace:manage')],
    params: Id,
    handler: async ({ params }, req) => team.deleteWorkspace(ctx, req.scope!, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/workspaces/:id/restore',
    summary: 'Restore a workspace from Trash',
    tags: ['Workspaces'],
    middleware: [...scoped, requirePermission('workspace:manage')],
    params: Id,
    response: WorkspaceOut,
    handler: async ({ params }, req) => team.restoreWorkspace(ctx, req.scope!, actor(req), params.id),
  });

  // Members and invitations
  const MemberOut = z
    .object({
      membershipId: z.string(),
      userId: z.string(),
      name: z.string(),
      email: z.string(),
      role: z.string(),
      workspaceId: z.string().nullable(),
      workspaceName: z.string().nullable(),
      mfaEnabled: z.boolean(),
      lastLoginAt: z.date().nullable(),
    })
    .openapi('Member');
  route(r, P, {
    method: 'get',
    path: '/members',
    summary: 'People and their roles',
    tags: ['Team'],
    middleware: [...scoped, requirePermission('member:view')],
    response: z.array(MemberOut),
    handler: async (_i, req) => team.listMembers(ctx, req.scope!),
  });
  route(r, P, {
    method: 'patch',
    path: '/members/:id',
    summary: 'Change a member’s role',
    tags: ['Team'],
    middleware: [...scoped, requirePermission('member:manage')],
    params: Id,
    body: z.object({ role: AssignableRole }),
    handler: async ({ params, body }, req) =>
      team.changeRole(ctx, req.scope!, actor(req), params.id, body.role),
  });
  route(r, P, {
    method: 'delete',
    path: '/members/:id',
    summary: 'Remove a membership (the last Tenant Owner cannot be removed)',
    tags: ['Team'],
    middleware: [...scoped, requirePermission('member:manage')],
    params: Id,
    handler: async ({ params }, req) => team.removeMember(ctx, req.scope!, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/members/:id/sign-out',
    summary: 'Sign a member out of this organisation on every device (their membership stays)',
    tags: ['Team'],
    middleware: [...scoped, requirePermission('member:manage')],
    params: Id,
    handler: async ({ params }, req) => team.signOutMember(ctx, req.scope!, actor(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/invitations',
    summary: 'Pending invitations',
    tags: ['Team'],
    middleware: [...scoped, requirePermission('member:invite')],
    response: z.array(
      z.object({
        id: z.string(),
        email: z.string(),
        role: z.string(),
        workspaceId: z.string().nullable(),
        expiresAt: z.date(),
      }),
    ),
    handler: async (_i, req) => team.listInvitations(ctx, req.scope!),
  });
  route(r, P, {
    method: 'post',
    path: '/invitations',
    summary: 'Invite someone by email',
    tags: ['Team'],
    status: 202,
    middleware: [...scoped, requirePermission('member:invite')],
    body: z.object({
      email: z.email().max(254),
      role: AssignableRole,
      workspaceId: z.uuid().nullable().optional(),
    }),
    handler: async ({ body }, req) => team.invite(ctx, req.scope!, actor(req), body),
  });
  route(r, P, {
    method: 'delete',
    path: '/invitations/:id',
    summary: 'Revoke a pending invitation',
    tags: ['Team'],
    middleware: [...scoped, requirePermission('member:invite')],
    params: Id,
    handler: async ({ params }, req) => team.revokeInvitation(ctx, req.scope!, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/invitations/accept',
    summary: 'Accept an invitation as a signed-in user',
    tags: ['Team'],
    middleware: base,
    body: z.object({ token: z.string().min(20).max(200) }),
    response: z.object({ tenantId: z.string() }),
    handler: async ({ body }, req) => team.acceptInvitation(ctx, req.auth!.sub, body.token, meta(req)),
  });
  route(r, P, {
    method: 'post',
    path: '/invitations/signup',
    summary: 'Create an account from an invitation and sign in',
    tags: ['Team'],
    auth: false,
    body: z.object({
      token: z.string().min(20).max(200),
      name: z.string().trim().min(1).max(120),
      password: z.string().min(12).max(128),
      locale: z.enum(['en', 'fr']).default('en'),
    }),
    response: z.object({ next: z.enum(['done', 'mfa', 'mfa_setup']), tenantId: z.string().nullable() }),
    handler: async ({ body }, req, res) => {
      const s = await team.signUpWithInvitation(
        ctx,
        body.token,
        body.name,
        body.password,
        body.locale,
        meta(req),
      );
      setSessionCookies(res, ctx.config, s);
      return { next: s.next, tenantId: s.tenantId ?? null };
    },
  });

  // Sessions and devices
  route(r, P, {
    method: 'get',
    path: '/sessions',
    summary: 'My signed-in devices',
    tags: ['Me'],
    middleware: base,
    response: z.array(
      z.object({
        id: z.string(),
        deviceName: z.string().nullable(),
        ip: z.string().nullable(),
        lastUsedAt: z.date(),
        createdAt: z.date(),
        current: z.boolean(),
      }),
    ),
    handler: async (_i, req) => team.listSessions(ctx, req.auth!.sub, req.auth!.sid),
  });
  route(r, P, {
    method: 'delete',
    path: '/sessions/:id',
    summary: 'Sign out one of my devices',
    tags: ['Me'],
    middleware: base,
    params: Id,
    handler: async ({ params }, req) => {
      if (!(await revokeFamilyOf(ctx, params.id, req.auth!.sub))) throw new AppError('not_found');
    },
  });

  // Audit log
  route(r, P, {
    method: 'get',
    path: '/audit-log',
    summary: 'Audit trail for the organisation (newest first)',
    tags: ['Security'],
    middleware: [...scoped, requirePermission('audit:view')],
    query: z.object({
      before: z.uuid().optional(),
      action: z.string().max(60).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
    }),
    response: z.array(
      z.object({
        id: z.string(),
        action: z.string(),
        actorId: z.string().nullable(),
        actorType: z.string(),
        entityType: z.string().nullable(),
        entityId: z.string().nullable(),
        ip: z.string().nullable(),
        workspaceId: z.string().nullable(),
        data: z.unknown(),
        createdAt: z.date(),
      }),
    ),
    handler: async ({ query }, req) => team.listAudit(ctx, req.scope!, query),
  });

  // Health
  route(r, P, {
    method: 'get',
    path: '/healthz',
    summary: 'Liveness',
    tags: ['System'],
    auth: false,
    response: z.object({ status: z.literal('ok') }),
    handler: async () => ({ status: 'ok' as const }),
  });
  route(r, P, {
    method: 'get',
    path: '/readyz',
    summary: 'Readiness: database reachable',
    tags: ['System'],
    auth: false,
    response: z.object({ status: z.literal('ready'), db: z.literal('ok') }),
    handler: async () => {
      await ctx.sysDb.$queryRaw`SELECT 1`;
      return { status: 'ready' as const, db: 'ok' as const };
    },
  });

  return r;
}
