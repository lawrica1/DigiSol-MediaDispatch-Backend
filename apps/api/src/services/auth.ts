import argon2 from 'argon2';
import { AppError, ARGON2_OPTIONS, MFA_REQUIRED_ROLES, newId, type Role } from '@md/core';
import type { User } from '@md/db';
import type { AppContext } from '../context.js';
import { sendInBackground } from '../lib/mailer.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { base32Decode, newTotpSecret, otpauthUri, verifyTotp } from '../lib/totp.js';
import { audit } from './audit.js';

export const MAX_FAILED_LOGINS = 5;
export const BOT_CHECK_AFTER_FAILURES = 3;
export const LOCK_MINUTES = 15;
const MAGIC_LINK_MINUTES = 15;
const RESET_MINUTES = 30;
const VERIFY_HOURS = 48;
const RECOVERY_CODES = 10;

/** Pre-computed hash used when the email is unknown, so response time does not reveal whether an account exists. */
let dummyHash: Promise<string> | undefined;
function getDummyHash(): Promise<string> {
  dummyHash ??= argon2.hash(randomToken(16), ARGON2_OPTIONS);
  return dummyHash;
}

export interface RequestMeta {
  ip?: string | undefined;
  userAgent?: string | undefined;
  requestId?: string | undefined;
}

export type NextStep = 'done' | 'mfa' | 'mfa_setup';

export interface IssuedSession {
  sessionId: string;
  familyId: string;
  refreshToken: string;
  accessToken: string;
  tenantId: string | undefined;
  next: NextStep;
  expiresAt: Date;
}

export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function hashPassword(ctx: AppContext, password: string): Promise<string> {
  if (await ctx.breach.isBreached(password))
    throw new AppError('validation_failed', 'breached password', { password: 'password_breached' });
  return argon2.hash(password, ARGON2_OPTIONS);
}

/** Roles of a user in a tenant across all workspaces (tenant-wide roles have workspace_id NULL). */
export async function rolesInTenant(ctx: AppContext, userId: string, tenantId: string): Promise<Role[]> {
  const ms = await ctx.sysDb.membership.findMany({ where: { userId, tenantId }, select: { role: true } });
  return [...new Set(ms.map((m) => m.role as Role))];
}

async function defaultTenant(ctx: AppContext, userId: string): Promise<string | undefined> {
  const m = await ctx.sysDb.membership.findFirst({
    where: { userId, tenant: { status: { in: ['active', 'read_only'] }, deletedAt: null } },
    orderBy: { createdAt: 'asc' },
    select: { tenantId: true },
  });
  return m?.tenantId;
}

async function nextStepFor(ctx: AppContext, user: User, tenantId: string | undefined): Promise<NextStep> {
  if (user.totpEnabledAt) return 'mfa';
  if ((await ctx.sysDb.webauthnCredential.count({ where: { userId: user.id } })) > 0) return 'mfa';
  if (user.isSuperAdmin) return 'mfa_setup';
  if (tenantId) {
    const roles = await rolesInTenant(ctx, user.id, tenantId);
    if (roles.some((r) => MFA_REQUIRED_ROLES.has(r))) return 'mfa_setup';
  }
  return 'done';
}

/** Creates a session row and tokens. `mfaVerified` is true only when no second factor is pending. */
export async function issueSession(
  ctx: AppContext,
  user: User,
  meta: RequestMeta,
  opts: {
    tenantId?: string | undefined;
    familyId?: string;
    mfaVerified?: boolean;
    mfaMethod?: string | null | undefined;
    /** read-only Super Admin impersonation: the session ends with it */
    impersonationId?: string | null | undefined;
    expiresAt?: Date | undefined;
  } = {},
): Promise<IssuedSession> {
  const tenantId = opts.tenantId ?? (await defaultTenant(ctx, user.id));
  const next: NextStep = opts.mfaVerified ? 'done' : await nextStepFor(ctx, user, tenantId);
  const mfaVerified = next === 'done';
  const refreshToken = randomToken(32);
  const familyId = opts.familyId ?? newId();
  const expiresAt =
    opts.expiresAt ?? new Date(ctx.now().getTime() + ctx.config.REFRESH_TOKEN_TTL_DAYS * 86_400_000);
  const s = await ctx.sysDb.session.create({
    data: {
      userId: user.id,
      tenantId: tenantId ?? null,
      familyId,
      refreshTokenHash: sha256(refreshToken),
      mfaVerified,
      mfaMethod: mfaVerified ? (opts.mfaMethod ?? null) : null,
      userAgent: meta.userAgent?.slice(0, 512) ?? null,
      ip: meta.ip ?? null,
      deviceName: deviceName(meta.userAgent),
      expiresAt,
      impersonationId: opts.impersonationId ?? null,
    },
  });
  const accessToken = await ctx.tokens.sign({
    sub: user.id,
    sid: s.id,
    tid: tenantId,
    mfa: mfaVerified,
    sa: user.isSuperAdmin,
    hk: mfaVerified && opts.mfaMethod === 'webauthn',
  });
  return { sessionId: s.id, familyId, refreshToken, accessToken, tenantId, next, expiresAt };
}

function deviceName(ua: string | undefined): string | null {
  if (!ua) return null;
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
            : 'Unknown OS';
  const br = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : /Tauri/.test(ua)
            ? 'Desktop app'
            : 'Browser';
  return `${br} on ${os}`;
}

// ───────────────────────────── Sign-up and email verification ─────────────────────────────

export interface SignUpInput {
  email: string;
  password: string;
  name: string;
  organisation: string;
  locale: 'en' | 'fr';
  turnstileToken?: string | undefined;
}

function slugify(s: string): string {
  return (
    s
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) || 'org'
  );
}

/**
 * Creates the user, a tenant owned by them and a first workspace, then emails a verification link.
 * The response is identical whether or not the email already exists (no account enumeration).
 */
export async function signUp(ctx: AppContext, input: SignUpInput, meta: RequestMeta): Promise<void> {
  if (!(await ctx.bot.verify(input.turnstileToken, meta.ip))) throw new AppError('bot_check_failed');
  const email = normaliseEmail(input.email);
  await ctx.limiter.hit('auth:mail', email);
  const existing = await ctx.sysDb.user.findUnique({ where: { email } });
  if (existing) {
    sendInBackground(
      ctx.mailer,
      {
        to: email,
        template: 'signup_existing',
        subject: input.locale === 'fr' ? 'Vous avez déjà un compte' : 'You already have an account',
        text:
          input.locale === 'fr'
            ? `Quelqu’un a essayé de créer un compte avec cette adresse. Si c’était vous, connectez-vous ou réinitialisez votre mot de passe : ${ctx.config.PUBLIC_WEB_URL}/login`
            : `Someone tried to sign up with this address. If it was you, sign in or reset your password: ${ctx.config.PUBLIC_WEB_URL}/login`,
      },
      ctx.log,
    );
    return;
  }
  const passwordHash = await hashPassword(ctx, input.password);
  const base = slugify(input.organisation);
  const slug = `${base}-${
    randomToken(3)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 4) || 'x'
  }`;
  const user = await ctx.sysDb.$transaction(async (tx) => {
    const u = await tx.user.create({
      data: { email, name: input.name.trim(), passwordHash, locale: input.locale },
    });
    const t = await tx.tenant.create({
      data: { name: input.organisation.trim(), slug, defaultLocale: input.locale, createdBy: u.id },
    });
    await tx.workspace.create({
      data: {
        tenantId: t.id,
        name: input.organisation.trim(),
        slug: 'main',
        type: 'internal',
        locale: input.locale,
        createdBy: u.id,
      },
    });
    await tx.membership.create({
      data: { tenantId: t.id, userId: u.id, workspaceId: null, role: 'tenant_owner', createdBy: u.id },
    });
    const { wrapped } = ctx.keys.newDataKey(t.id);
    await tx.tenantKey.create({ data: { tenantId: t.id, encryptedKey: wrapped } });
    return u;
  });
  await sendEmailVerification(ctx, user);
  await audit(ctx.sysDb, ctx.log, {
    actorId: user.id,
    actorType: 'user',
    action: 'auth.signup',
    entityType: 'user',
    entityId: user.id,
    ...meta,
  });
}

async function createAuthToken(
  ctx: AppContext,
  userId: string,
  type: 'magic_link' | 'password_reset' | 'email_verify',
  minutes: number,
) {
  const token = randomToken(32);
  await ctx.sysDb.authToken.create({
    data: {
      userId,
      type,
      tokenHash: sha256(token),
      expiresAt: new Date(ctx.now().getTime() + minutes * 60_000),
    },
  });
  return token;
}

/** Marks a one-time token used (atomically) and returns its user, or throws for invalid/expired/used tokens. */
async function consumeAuthToken(
  ctx: AppContext,
  token: string,
  type: 'magic_link' | 'password_reset' | 'email_verify',
): Promise<User> {
  const now = ctx.now();
  const res = await ctx.sysDb.authToken.updateManyAndReturn({
    where: { tokenHash: sha256(token), type, usedAt: null, expiresAt: { gt: now } },
    data: { usedAt: now },
  });
  const row = res[0];
  if (!row) throw new AppError('unauthenticated', 'invalid or expired link');
  const user = await ctx.sysDb.user.findUnique({ where: { id: row.userId } });
  if (!user || user.deletedAt) throw new AppError('unauthenticated');
  return user;
}

async function sendEmailVerification(ctx: AppContext, user: User): Promise<void> {
  const token = await createAuthToken(ctx, user.id, 'email_verify', VERIFY_HOURS * 60);
  const url = `${ctx.config.PUBLIC_WEB_URL}/verify-email?token=${token}`;
  const fr = user.locale === 'fr';
  sendInBackground(
    ctx.mailer,
    {
      to: user.email,
      template: 'email_verify',
      subject: fr ? 'Confirmez votre adresse e-mail' : 'Confirm your email address',
      text: fr
        ? `Bienvenue sur DigiSol MediaDispatch. Confirmez votre adresse (valable 48 h) : ${url}`
        : `Welcome to DigiSol MediaDispatch. Confirm your address (valid for 48 hours): ${url}`,
    },
    ctx.log,
  );
}

export async function verifyEmail(ctx: AppContext, token: string, meta: RequestMeta): Promise<void> {
  const user = await consumeAuthToken(ctx, token, 'email_verify');
  await ctx.sysDb.user.update({ where: { id: user.id }, data: { emailVerifiedAt: ctx.now() } });
  await audit(ctx.sysDb, ctx.log, {
    actorId: user.id,
    actorType: 'user',
    action: 'auth.email_verified',
    ...meta,
  });
}

// ───────────────────────────── Password login ─────────────────────────────

export interface LoginInput {
  email: string;
  password: string;
  turnstileToken?: string | undefined;
}

export async function login(ctx: AppContext, input: LoginInput, meta: RequestMeta): Promise<IssuedSession> {
  const email = normaliseEmail(input.email);
  await ctx.limiter.hit('auth:ip', meta.ip ?? 'unknown');
  await ctx.limiter.hit('auth:email', email);
  const user = await ctx.sysDb.user.findUnique({ where: { email } });

  if (
    user &&
    user.failedLoginCount >= BOT_CHECK_AFTER_FAILURES &&
    !(await ctx.bot.verify(input.turnstileToken, meta.ip))
  )
    throw new AppError('bot_check_failed', 'bot check required after failed attempts');

  if (user?.lockedUntil && user.lockedUntil > ctx.now()) {
    await argon2.verify(await getDummyHash(), input.password).catch(() => false);
    throw new AppError('account_locked');
  }

  const ok = user?.passwordHash
    ? await argon2.verify(user.passwordHash, input.password).catch(() => false)
    : (await argon2.verify(await getDummyHash(), input.password).catch(() => false)) && false;

  if (!user || !ok || user.deletedAt) {
    if (user) {
      const failed = user.failedLoginCount + 1;
      const lock = failed >= MAX_FAILED_LOGINS ? new Date(ctx.now().getTime() + LOCK_MINUTES * 60_000) : null;
      await ctx.sysDb.user.update({
        where: { id: user.id },
        data: { failedLoginCount: failed, lockedUntil: lock },
      });
      await audit(ctx.sysDb, ctx.log, {
        actorId: user.id,
        actorType: 'user',
        action: lock ? 'auth.locked' : 'auth.login_failed',
        data: { failed },
        ...meta,
      });
      if (lock) throw new AppError('account_locked');
    } else {
      await audit(ctx.sysDb, ctx.log, {
        actorType: 'user',
        action: 'auth.login_failed_unknown',
        data: { emailHash: sha256(email).slice(0, 16) },
        ...meta,
      });
    }
    throw new AppError('unauthenticated', 'invalid credentials');
  }
  if (!user.emailVerifiedAt) {
    await sendEmailVerification(ctx, user);
    throw new AppError('forbidden', 'email_not_verified');
  }
  if (user.passwordHash && argon2.needsRehash(user.passwordHash, ARGON2_OPTIONS)) {
    await ctx.sysDb.user.update({
      where: { id: user.id },
      data: { passwordHash: await argon2.hash(input.password, ARGON2_OPTIONS) },
    });
  }
  await ctx.sysDb.user.update({
    where: { id: user.id },
    data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: ctx.now() },
  });
  await ctx.limiter.reset('auth:email', email);
  const s = await issueSession(ctx, user, meta);
  await audit(ctx.sysDb, ctx.log, {
    tenantId: s.tenantId,
    actorId: user.id,
    actorType: user.isSuperAdmin ? 'super_admin' : 'user',
    action: 'auth.login',
    data: { next: s.next, method: 'password' },
    ...meta,
  });
  return s;
}

// ───────────────────────────── Magic link and password reset ─────────────────────────────

export async function requestMagicLink(
  ctx: AppContext,
  emailRaw: string,
  turnstileToken: string | undefined,
  meta: RequestMeta,
): Promise<void> {
  if (!(await ctx.bot.verify(turnstileToken, meta.ip))) throw new AppError('bot_check_failed');
  const email = normaliseEmail(emailRaw);
  await ctx.limiter.hit('auth:mail', email);
  const user = await ctx.sysDb.user.findUnique({ where: { email } });
  if (!user || user.deletedAt) return;
  const token = await createAuthToken(ctx, user.id, 'magic_link', MAGIC_LINK_MINUTES);
  const url = `${ctx.config.PUBLIC_WEB_URL}/magic?token=${token}`;
  const fr = user.locale === 'fr';
  sendInBackground(
    ctx.mailer,
    {
      to: email,
      template: 'magic_link',
      subject: fr ? 'Votre lien de connexion' : 'Your sign-in link',
      text: fr
        ? `Cliquez pour vous connecter (valable 15 minutes, une seule fois) : ${url}`
        : `Click to sign in (valid for 15 minutes, once): ${url}`,
    },
    ctx.log,
  );
}

export async function consumeMagicLink(
  ctx: AppContext,
  token: string,
  meta: RequestMeta,
): Promise<IssuedSession> {
  const user = await consumeAuthToken(ctx, token, 'magic_link');
  if (!user.emailVerifiedAt)
    await ctx.sysDb.user.update({ where: { id: user.id }, data: { emailVerifiedAt: ctx.now() } });
  const s = await issueSession(ctx, user, meta);
  await audit(ctx.sysDb, ctx.log, {
    tenantId: s.tenantId,
    actorId: user.id,
    actorType: 'user',
    action: 'auth.login',
    data: { next: s.next, method: 'magic_link' },
    ...meta,
  });
  return s;
}

export async function requestPasswordReset(
  ctx: AppContext,
  emailRaw: string,
  turnstileToken: string | undefined,
  meta: RequestMeta,
): Promise<void> {
  if (!(await ctx.bot.verify(turnstileToken, meta.ip))) throw new AppError('bot_check_failed');
  const email = normaliseEmail(emailRaw);
  await ctx.limiter.hit('auth:mail', email);
  const user = await ctx.sysDb.user.findUnique({ where: { email } });
  if (!user || user.deletedAt) return;
  const token = await createAuthToken(ctx, user.id, 'password_reset', RESET_MINUTES);
  const url = `${ctx.config.PUBLIC_WEB_URL}/reset-password?token=${token}`;
  const fr = user.locale === 'fr';
  sendInBackground(
    ctx.mailer,
    {
      to: email,
      template: 'password_reset',
      subject: fr ? 'Réinitialiser votre mot de passe' : 'Reset your password',
      text: fr
        ? `Choisissez un nouveau mot de passe (lien valable 30 minutes) : ${url}\nSi vous n’avez rien demandé, ignorez ce message.`
        : `Choose a new password (link valid for 30 minutes): ${url}\nIf you did not ask for this, ignore this email.`,
    },
    ctx.log,
  );
}

export async function resetPassword(
  ctx: AppContext,
  token: string,
  password: string,
  meta: RequestMeta,
): Promise<void> {
  // Validate the new password first so a rejected password does not burn the emailed link.
  const passwordHash = await hashPassword(ctx, password);
  const user = await consumeAuthToken(ctx, token, 'password_reset');
  await ctx.sysDb.$transaction([
    ctx.sysDb.user.update({
      where: { id: user.id },
      data: {
        passwordHash,
        failedLoginCount: 0,
        lockedUntil: null,
        emailVerifiedAt: user.emailVerifiedAt ?? ctx.now(),
      },
    }),
    ctx.sysDb.session.updateMany({
      where: { userId: user.id, revokedAt: null },
      data: { revokedAt: ctx.now() },
    }),
  ]);
  await audit(ctx.sysDb, ctx.log, {
    actorId: user.id,
    actorType: 'user',
    action: 'auth.password_reset',
    data: { sessionsRevoked: true },
    ...meta,
  });
}

export async function changePassword(
  ctx: AppContext,
  userId: string,
  currentSessionId: string,
  current: string,
  next: string,
  meta: RequestMeta,
): Promise<void> {
  const user = await ctx.sysDb.user.findUniqueOrThrow({ where: { id: userId } });
  if (!user.passwordHash || !(await argon2.verify(user.passwordHash, current).catch(() => false)))
    throw new AppError('validation_failed', 'wrong current password', { currentPassword: 'incorrect' });
  const passwordHash = await hashPassword(ctx, next);
  const cur = await ctx.sysDb.session.findUniqueOrThrow({
    where: { id: currentSessionId },
    select: { familyId: true },
  });
  await ctx.sysDb.$transaction([
    ctx.sysDb.user.update({ where: { id: userId }, data: { passwordHash } }),
    ctx.sysDb.session.updateMany({
      where: { userId, revokedAt: null, familyId: { not: cur.familyId } },
      data: { revokedAt: ctx.now() },
    }),
  ]);
  await audit(ctx.sysDb, ctx.log, {
    actorId: userId,
    actorType: 'user',
    action: 'auth.password_changed',
    ...meta,
  });
}

export async function revokeFamilyOf(ctx: AppContext, sessionId: string, userId: string): Promise<boolean> {
  const s = await ctx.sysDb.session.findFirst({
    where: { id: sessionId, userId },
    select: { familyId: true },
  });
  if (!s) return false;
  await ctx.sysDb.session.updateMany({
    where: { familyId: s.familyId, revokedAt: null },
    data: { revokedAt: ctx.now() },
  });
  return true;
}

// ───────────────────────────── Refresh-token rotation ─────────────────────────────

export async function refresh(
  ctx: AppContext,
  refreshToken: string,
  meta: RequestMeta,
): Promise<IssuedSession> {
  const s = await ctx.sysDb.session.findUnique({
    where: { refreshTokenHash: sha256(refreshToken) },
    include: { user: true },
  });
  if (!s) throw new AppError('unauthenticated');
  if (s.revokedAt || s.replacedById) {
    // Reuse of a rotated token: assume theft and revoke the whole family.
    await ctx.sysDb.session.updateMany({
      where: { familyId: s.familyId, revokedAt: null },
      data: { revokedAt: ctx.now() },
    });
    await audit(ctx.sysDb, ctx.log, {
      tenantId: s.tenantId,
      actorId: s.userId,
      actorType: 'user',
      action: 'auth.refresh_reuse_detected',
      data: { familyId: s.familyId },
      ...meta,
    });
    throw new AppError('unauthenticated', 'refresh token reuse');
  }
  if (s.expiresAt <= ctx.now() || s.user.deletedAt) throw new AppError('unauthenticated');
  // Inactivity limit: each refresh creates the next row, so its creation time is the last activity (access tokens
  // last minutes, so an active tab refreshes long before this). The sign-in then has to be repeated.
  if (ctx.now().getTime() - s.createdAt.getTime() > ctx.config.SESSION_IDLE_HOURS * 3_600_000) {
    await ctx.sysDb.session.updateMany({
      where: { familyId: s.familyId, revokedAt: null },
      data: { revokedAt: ctx.now() },
    });
    throw new AppError('unauthenticated', 'session idle too long');
  }
  const next = await issueSession(ctx, s.user, meta, {
    tenantId: s.tenantId ?? undefined,
    familyId: s.familyId,
    mfaVerified: s.mfaVerified,
    mfaMethod: s.mfaMethod,
    // Absolute lifetime: the expiry set at sign-in carries over to every rotated token (ASVS 5.0 V7.3.2).
    expiresAt: s.expiresAt,
    ...(s.impersonationId ? { impersonationId: s.impersonationId } : {}),
  });
  const claimed = await ctx.sysDb.session.updateMany({
    where: { id: s.id, replacedById: null, revokedAt: null },
    data: { replacedById: next.sessionId, lastUsedAt: ctx.now() },
  });
  if (claimed.count !== 1) {
    // Lost a race with a concurrent refresh using the same token: treat as reuse.
    await ctx.sysDb.session.updateMany({
      where: { familyId: s.familyId, revokedAt: null },
      data: { revokedAt: ctx.now() },
    });
    throw new AppError('unauthenticated', 'refresh token reuse');
  }
  return next;
}

/** Ends the sign-in on this device: every session row of the rotation family is revoked. */
export async function logout(
  ctx: AppContext,
  sessionId: string,
  userId: string,
  meta: RequestMeta,
): Promise<void> {
  await revokeFamilyOf(ctx, sessionId, userId);
  await audit(ctx.sysDb, ctx.log, { actorId: userId, actorType: 'user', action: 'auth.logout', ...meta });
}

/** Re-issues tokens for the same session (after MFA or a tenant switch) with a fresh refresh token. */
export async function reissue(
  ctx: AppContext,
  sessionId: string,
  meta: RequestMeta,
  change: { tenantId?: string; mfaVerified?: boolean; mfaMethod?: string },
): Promise<IssuedSession> {
  const s = await ctx.sysDb.session.findUniqueOrThrow({ where: { id: sessionId }, include: { user: true } });
  if (s.revokedAt || s.replacedById) throw new AppError('unauthenticated');
  const next = await issueSession(ctx, s.user, meta, {
    tenantId: change.tenantId ?? s.tenantId ?? undefined,
    familyId: s.familyId,
    mfaVerified: change.mfaVerified ?? s.mfaVerified,
    mfaMethod: change.mfaMethod ?? s.mfaMethod,
  });
  await ctx.sysDb.session.update({ where: { id: s.id }, data: { replacedById: next.sessionId } });
  return next;
}

export async function switchTenant(
  ctx: AppContext,
  sessionId: string,
  userId: string,
  tenantId: string,
  meta: RequestMeta,
): Promise<IssuedSession> {
  const m = await ctx.sysDb.membership.findFirst({
    where: { userId, tenantId, tenant: { deletedAt: null, status: { not: 'closed' } } },
  });
  const u = await ctx.sysDb.user.findUniqueOrThrow({ where: { id: userId } });
  if (!m && !u.isSuperAdmin) throw new AppError('forbidden');
  const s = await reissue(ctx, sessionId, meta, { tenantId });
  // A tenant that requires MFA for this user's roles keeps the session at "mfa" until verified.
  await audit(ctx.sysDb, ctx.log, {
    tenantId,
    actorId: userId,
    actorType: u.isSuperAdmin && !m ? 'super_admin' : 'user',
    action: 'auth.switch_tenant',
    ...meta,
  });
  return s;
}

// ───────────────────────────── TOTP second factor ─────────────────────────────

export async function startTotpSetup(
  ctx: AppContext,
  userId: string,
): Promise<{ secret: string; uri: string }> {
  const user = await ctx.sysDb.user.findUniqueOrThrow({ where: { id: userId } });
  if (user.totpEnabledAt) throw new AppError('conflict', 'totp already enabled');
  const secret = newTotpSecret();
  await ctx.sysDb.user.update({
    where: { id: userId },
    data: { totpSecretEnc: ctx.keys.sealPlatform(secret, `totp:${userId}`) },
  });
  return { secret, uri: otpauthUri(secret, user.email) };
}

/** Confirms the authenticator, enables TOTP, returns one-time recovery codes and upgrades the session to MFA-verified. */
export async function enableTotp(
  ctx: AppContext,
  userId: string,
  sessionId: string,
  code: string,
  meta: RequestMeta,
): Promise<{ recoveryCodes: string[]; session: IssuedSession }> {
  const user = await ctx.sysDb.user.findUniqueOrThrow({ where: { id: userId } });
  if (user.totpEnabledAt || !user.totpSecretEnc) throw new AppError('conflict', 'no pending totp setup');
  await ctx.limiter.hit('auth:mfa', userId);
  const secret = base32Decode(ctx.keys.openPlatform(user.totpSecretEnc, `totp:${userId}`));
  if (verifyTotp(secret, code, ctx.now().getTime()) === null)
    throw new AppError('validation_failed', 'wrong code', { code: 'incorrect' });
  await ctx.limiter.reset('auth:mfa', userId);
  const codes = Array.from({ length: RECOVERY_CODES }, () =>
    randomToken(8)
      .replace(/[^A-Za-z0-9]/g, 'x')
      .slice(0, 10)
      .toUpperCase(),
  );
  // Codes have about 50 bits of entropy, so they are stored like passwords: salted argon2id (ASVS 5.0 V6.5.2).
  const hashes = await Promise.all(codes.map((c) => argon2.hash(c, ARGON2_OPTIONS)));
  await ctx.sysDb.$transaction([
    ctx.sysDb.user.update({ where: { id: userId }, data: { totpEnabledAt: ctx.now() } }),
    ctx.sysDb.recoveryCode.deleteMany({ where: { userId } }),
    ctx.sysDb.recoveryCode.createMany({ data: hashes.map((codeHash) => ({ userId, codeHash })) }),
  ]);
  await audit(ctx.sysDb, ctx.log, {
    actorId: userId,
    actorType: 'user',
    action: 'auth.totp_enabled',
    ...meta,
  });
  const session = await reissue(ctx, sessionId, meta, { mfaVerified: true, mfaMethod: 'totp' });
  return { recoveryCodes: codes, session };
}

/** Verifies a TOTP or a recovery code for a pending session and upgrades it. Replayed TOTP codes are rejected. */
export async function verifyMfa(
  ctx: AppContext,
  userId: string,
  sessionId: string,
  code: string,
  meta: RequestMeta,
): Promise<IssuedSession> {
  await ctx.limiter.hit('auth:mfa', userId);
  const user = await ctx.sysDb.user.findUniqueOrThrow({ where: { id: userId } });
  if (!user.totpEnabledAt || !user.totpSecretEnc) throw new AppError('conflict', 'totp not enabled');
  const trimmed = code.replace(/\s+/g, '');
  let ok = false;
  let method = 'totp';
  if (/^\d{6}$/.test(trimmed)) {
    const secret = base32Decode(ctx.keys.openPlatform(user.totpSecretEnc, `totp:${userId}`));
    const counter = verifyTotp(secret, trimmed, ctx.now().getTime());
    if (counter !== null) {
      // Atomic replay guard shared by every API instance: the same or an older time step is refused.
      const claimed = await ctx.sysDb.user.updateMany({
        where: { id: userId, OR: [{ totpLastCounter: null }, { totpLastCounter: { lt: counter } }] },
        data: { totpLastCounter: counter },
      });
      ok = claimed.count === 1;
    }
  } else {
    const code = trimmed.toUpperCase();
    const open = await ctx.sysDb.recoveryCode.findMany({ where: { userId, usedAt: null } });
    let match: string | undefined;
    for (const r of open) {
      const hit = r.codeHash.startsWith('$argon2')
        ? await argon2.verify(r.codeHash, code).catch(() => false)
        : r.codeHash === sha256(code); // codes issued before 3.7
      if (hit) match = r.id;
    }
    // Claimed atomically, so the same code cannot be used twice at the same moment.
    const used = match
      ? await ctx.sysDb.recoveryCode.updateMany({
          where: { id: match, usedAt: null },
          data: { usedAt: ctx.now() },
        })
      : { count: 0 };
    ok = used.count === 1;
    method = 'recovery';
    if (ok)
      await audit(ctx.sysDb, ctx.log, {
        actorId: userId,
        actorType: 'user',
        action: 'auth.recovery_code_used',
        ...meta,
      });
  }
  if (!ok) {
    await audit(ctx.sysDb, ctx.log, {
      actorId: userId,
      actorType: 'user',
      action: 'auth.mfa_failed',
      ...meta,
    });
    throw new AppError('validation_failed', 'wrong code', { code: 'incorrect' });
  }
  await ctx.limiter.reset('auth:mfa', userId);
  await audit(ctx.sysDb, ctx.log, {
    actorId: userId,
    actorType: 'user',
    action: 'auth.mfa_verified',
    ...meta,
  });
  return reissue(ctx, sessionId, meta, { mfaVerified: true, mfaMethod: method });
}
