import type { NextFunction, Request, Response } from 'express';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { AppError, can, type Permission, type Role } from '@md/core';
import { cfAccessSettings, ipAllowed, keyMatches, parseCidrs, parseKey } from '@md/admin';
import type { AppContext } from '../../context.js';
import type { AuthInfo } from '../types.js';
import { audit } from '../../services/audit.js';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
const TOUCH_EVERY_MS = 60_000;

/**
 * Authenticates an organisation API key (mdk_) or a personal access token (mdp_). The key is found by its public
 * prefix through md_system (the organisation is not known yet; registered in SYSTEM-ROLE-USES.md), then compared
 * in constant time with the stored hash. A personal token stops working when its owner leaves the organisation.
 */
export async function apiKeyAuth(ctx: AppContext, raw: string, ip: string | undefined): Promise<AuthInfo> {
  const parsed = parseKey(raw);
  if (!parsed) throw new AppError('unauthenticated');
  const k = await ctx.sysDb.apiKey.findUnique({ where: { prefix: parsed.prefix } });
  const now = ctx.now();
  if (
    !k ||
    k.kind !== parsed.kind ||
    !keyMatches(raw, k.keyHash) ||
    k.revokedAt ||
    (k.expiresAt && k.expiresAt <= now)
  )
    throw new AppError('unauthenticated');
  await ctx.limiter.hit('api:key', k.id);
  let sub = k.createdBy ?? k.id;
  if (k.kind === 'personal') {
    const m = await ctx.sysDb.membership.findFirst({
      where: { userId: k.userId!, tenantId: k.tenantId, user: { deletedAt: null } },
      select: { userId: true },
    });
    if (!m) throw new AppError('unauthenticated');
    sub = m.userId;
  }
  if (!k.lastUsedAt || now.getTime() - k.lastUsedAt.getTime() > TOUCH_EVERY_MS)
    await ctx.sysDb.apiKey.update({ where: { id: k.id }, data: { lastUsedAt: now, lastUsedIp: ip ?? null } });
  return {
    sub,
    sid: k.id,
    tid: k.tenantId,
    mfa: true,
    sa: false,
    via: 'api_key',
    key: {
      id: k.id,
      kind: k.kind as 'org' | 'personal',
      scopes: k.scopes as Permission[],
      workspaceId: k.workspaceId,
    },
  };
}

const statusCache = new Map<string, { status: string; at: number }>();
export function forgetTenantStatus(tenantId: string): void {
  statusCache.delete(tenantId);
}

/**
 * Enforces the organisation's status and read-only sessions: a suspended or closed organisation is refused
 * (DigiSol staff can still look, read-only); a read-only organisation, a Super Admin impersonation and any
 * Super Admin acting in an organisation that is not their own may only read.
 */
export async function tenantGate(ctx: AppContext, req: Request): Promise<void> {
  const auth = req.auth!;
  const tid = auth.tid!;
  let hit = statusCache.get(tid);
  if (!hit || Date.now() - hit.at > 10_000) {
    const t = await ctx.sysDb.tenant.findUnique({
      where: { id: tid },
      select: { status: true, deletedAt: true },
    });
    hit = { status: !t || t.deletedAt ? 'closed' : t.status, at: Date.now() };
    statusCache.set(tid, hit);
  }
  const writing = !SAFE.has(req.method);
  if ((hit.status === 'suspended' || hit.status === 'closed') && !auth.imp)
    throw new AppError('tenant_suspended');
  if (writing && (hit.status === 'read_only' || auth.imp)) throw new AppError('read_only');
  if (auth.imp && !writing)
    await audit(ctx.sysDb, ctx.log, {
      tenantId: tid,
      actorId: auth.sub,
      actorType: 'super_admin',
      action: 'impersonation.view',
      entityType: 'impersonation',
      entityId: auth.imp.id,
      ip: req.ip,
      requestId: String(req.id),
      data: { path: req.path.slice(0, 200) },
    });
}

let jwks: { domain: string; get: JWTVerifyGetKey } | null = null;

/**
 * Guards the Super Admin console: a platform admin whose session was verified with a hardware security key,
 * reaching the API from DigiSol's network (Cloudflare Access JWT or an IP allowlist). Never during impersonation.
 */
export function requireAdminAccess(ctx: AppContext, opts: { jwks?: JWTVerifyGetKey } = {}) {
  const cidrs = ctx.config.ADMIN_ACCESS === 'cidr' ? parseCidrs(ctx.config.ADMIN_ALLOWED_CIDRS) : null;
  return async (req: Request, _res: Response, next: NextFunction) => {
    const a = req.auth;
    if (!a) throw new AppError('unauthenticated');
    if (!a.sa || a.via === 'api_key' || a.imp) throw new AppError('forbidden', 'platform admins only');
    if (!a.hk) throw new AppError('hardware_key_required');
    const mode = ctx.config.ADMIN_ACCESS;
    if (mode === 'cidr' && !ipAllowed(cidrs!, req.ip)) throw new AppError('forbidden', 'admin network');
    if (mode === 'cloudflare') {
      const token = req.get('cf-access-jwt-assertion');
      if (!token) throw new AppError('forbidden', 'cloudflare access missing');
      const s = cfAccessSettings(ctx.config.CF_ACCESS_TEAM_DOMAIN!);
      if (!opts.jwks && jwks?.domain !== s.issuer)
        jwks = { domain: s.issuer, get: createRemoteJWKSet(new URL(s.certsUrl)) };
      try {
        await jwtVerify(token, opts.jwks ?? jwks!.get, {
          issuer: s.issuer,
          audience: ctx.config.CF_ACCESS_AUD!,
          algorithms: ['RS256'],
        });
      } catch {
        throw new AppError('forbidden', 'cloudflare access invalid');
      }
    }
    req.scope = {
      tenantId: a.tid ?? '',
      workspaceId: undefined,
      roles: ['super_admin' as Role],
      tenantWide: true,
    };
    if (!can(req.scope.roles, 'platform:admin')) throw new AppError('forbidden');
    next();
  };
}
