import type { NextFunction, Request, Response } from 'express';
import { AppError, can, isUuid, newId, type Permission, type Role } from '@md/core';
import { withTenant } from '@md/db';
import type { AppContext } from '../../context.js';
import { safeEqual } from '../../lib/crypto.js';
import { cookieNames, CSRF_HEADER, csrfTokenFor } from '../cookies.js';
import { apiKeyAuth, tenantGate } from './admin.js';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
/** The only changes an impersonation session may make: ending itself or signing out. */
const IMP_WRITES = new Set(['/api/impersonation/end', '/api/auth/logout']);

export function requestId() {
  return (req: Request, res: Response, next: NextFunction) => {
    const incoming = req.get('x-request-id');
    req.id = incoming && /^[A-Za-z0-9-]{8,64}$/.test(incoming) ? incoming : newId();
    res.setHeader('x-request-id', req.id);
    next();
  };
}

export function meta(req: Request) {
  return { ip: req.ip, userAgent: req.get('user-agent'), requestId: String(req.id) };
}

/**
 * Rejects cross-site unsafe requests: the Origin (or Referer) must be an allowed web origin. Requests with a
 * bearer token (desktop app, API keys) are exempt because browsers never attach them automatically.
 */
export function originCheck(ctx: AppContext) {
  const allowed = new Set(
    ctx.config.CORS_ORIGINS.split(',')
      .map((s) => s.trim())
      .concat(ctx.config.PUBLIC_WEB_URL),
  );
  return (req: Request, _res: Response, next: NextFunction) => {
    if (SAFE.has(req.method) || req.get('authorization')?.startsWith('Bearer ')) return next();
    const origin =
      req.get('origin') ?? (req.get('referer') ? new URL(req.get('referer')!).origin : undefined);
    if (!origin || !allowed.has(origin)) throw new AppError('csrf_failed', `origin ${origin ?? 'missing'}`);
    next();
  };
}

/** Authenticates from the bearer header or the access cookie and checks the session is still live. */
export function authenticate(ctx: AppContext, opts: { optional?: boolean } = {}) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const header = req.get('authorization');
    const bearer = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    const token = bearer ?? (req.cookies?.[cookieNames(ctx.config).access] as string | undefined);
    if (!token) {
      if (opts.optional) return next();
      throw new AppError('unauthenticated');
    }
    if (bearer && /^md[kp]_/.test(bearer)) {
      req.auth = await apiKeyAuth(ctx, bearer, req.ip);
      return next();
    }
    const claims = await ctx.tokens.verify(token);
    if (!claims) throw new AppError('unauthenticated');
    // Rotation marks old rows replaced (their access tokens live out their short TTL); logout, password reset and
    // reuse detection set revoked_at on the whole family, which ends every access token of it immediately.
    const s = await ctx.sysDb.session.findUnique({
      where: { id: claims.sid },
      select: { revokedAt: true, expiresAt: true, familyId: true, impersonationId: true },
    });
    if (!s || s.revokedAt || s.expiresAt <= ctx.now()) throw new AppError('unauthenticated');
    let imp: { id: string; expiresAt: Date } | undefined;
    if (s.impersonationId) {
      const i = await ctx.sysDb.impersonation.findUnique({
        where: { id: s.impersonationId },
        select: { id: true, expiresAt: true, endedAt: true },
      });
      if (!i || i.endedAt || i.expiresAt <= ctx.now())
        throw new AppError('unauthenticated', 'impersonation over');
      imp = { id: i.id, expiresAt: i.expiresAt };
      // Impersonation is read-only everywhere, not only inside an organisation's data.
      if (!SAFE.has(req.method) && !IMP_WRITES.has(req.path)) throw new AppError('read_only');
    }
    if (!bearer && !SAFE.has(req.method)) {
      const sent = req.get(CSRF_HEADER) ?? '';
      const cookie = (req.cookies?.[cookieNames(ctx.config).csrf] as string | undefined) ?? '';
      const expected = csrfTokenFor(ctx.config, s.familyId);
      if (!safeEqual(sent, expected) || !safeEqual(cookie, expected)) throw new AppError('csrf_failed');
    }
    req.auth = { ...claims, via: bearer ? 'bearer' : 'cookie', ...(imp ? { imp } : {}) };
    await ctx.limiter.hit('api:user', claims.sub);
    next();
  };
}

/** Requires that any pending second factor has been completed. */
export function requireMfa() {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.auth) throw new AppError('unauthenticated');
    if (!req.auth.mfa) throw new AppError('mfa_required');
    next();
  };
}

/**
 * Resolves the tenant and workspace for the request and the caller's roles there. The workspace comes from the
 * X-Workspace-Id header; tenant-wide roles (workspace_id NULL) apply to every workspace.
 * `anyWorkspace` (only for listing the caller's own workspaces): without a header, roles held in any workspace count,
 * so a person who belongs to one workspace only can find it; the list itself is filtered by membership.
 */
export function tenantScope(ctx: AppContext, opts: { anyWorkspace?: boolean } = {}) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const auth = req.auth;
    if (!auth) throw new AppError('unauthenticated');
    if (!auth.tid) throw new AppError('forbidden', 'no active tenant');
    await tenantGate(ctx, req);
    const key = auth.key;
    let ws = req.get('x-workspace-id');
    if (ws !== undefined && !isUuid(ws))
      throw new AppError('validation_failed', 'bad workspace header', { workspace: 'invalid' });
    if (key?.workspaceId) {
      if (ws && ws !== key.workspaceId)
        throw new AppError('forbidden', 'key is limited to another workspace');
      ws = key.workspaceId;
    }
    if (key?.kind === 'org') {
      if (ws) {
        const exists = await withTenant(ctx.db, auth.tid, (tx) =>
          tx.workspace.findFirst({ where: { id: ws, deletedAt: null }, select: { id: true } }),
        );
        if (!exists) throw new AppError('not_found', 'workspace');
      }
      req.scope = {
        tenantId: auth.tid,
        workspaceId: ws,
        roles: [],
        tenantWide: !key.workspaceId,
        keyScopes: new Set(key.scopes),
        keyOnly: true,
      };
      return next();
    }
    const found = await withTenant(ctx.db, auth.tid, async (tx) => {
      if (ws) {
        const exists = await tx.workspace.findFirst({
          where: { id: ws, deletedAt: null },
          select: { id: true },
        });
        if (!exists) throw new AppError('not_found', 'workspace');
      }
      const ms = await tx.membership.findMany({
        where: {
          userId: auth.sub,
          ...(opts.anyWorkspace && !ws
            ? {}
            : { OR: [{ workspaceId: null }, ...(ws ? [{ workspaceId: ws }] : [])] }),
        },
        select: { role: true, workspaceId: true },
      });
      return {
        roles: [...new Set(ms.map((m) => m.role as Role))],
        tenantWide: ms.some((m) => m.workspaceId === null),
      };
    });
    const roles = found.roles;
    if (auth.sa) roles.push('super_admin');
    if (roles.length === 0) throw new AppError('forbidden', 'no role in this tenant or workspace');
    req.scope = {
      tenantId: auth.tid,
      workspaceId: ws,
      roles,
      tenantWide: (found.tenantWide && !key?.workspaceId) || auth.sa,
      ...(key ? { keyScopes: new Set(key.scopes) } : {}),
    };
    next();
  };
}

export function requirePermission(permission: Permission, opts: { workspace?: boolean } = {}) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const scope = req.scope;
    if (!scope) throw new AppError('unauthenticated');
    if (opts.workspace && !scope.workspaceId)
      throw new AppError('validation_failed', 'workspace required', { workspace: 'required' });
    const allowed = scope.keyScopes
      ? scope.keyScopes.has(permission) && (scope.keyOnly || can(scope.roles, permission))
      : can(scope.roles, permission);
    if (!allowed) throw new AppError('forbidden', `missing ${permission}`);
    next();
  };
}
