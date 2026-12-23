import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { AppError } from '@md/core';
import type { AppContext } from '../context.js';
import { audit } from './audit.js';
import { reissue, type IssuedSession, type RequestMeta } from './auth.js';

const CHALLENGE_MS = 5 * 60_000;

async function storeChallenge(ctx: AppContext, sessionId: string, challenge: string) {
  await ctx.sysDb.session.update({
    where: { id: sessionId },
    data: {
      webauthnChallenge: challenge,
      webauthnChallengeExpiresAt: new Date(ctx.now().getTime() + CHALLENGE_MS),
    },
  });
}

/** Returns and clears the pending challenge (single use). */
async function takeChallenge(ctx: AppContext, sessionId: string): Promise<string> {
  const s = await ctx.sysDb.session.findUniqueOrThrow({ where: { id: sessionId } });
  await ctx.sysDb.session.update({
    where: { id: sessionId },
    data: { webauthnChallenge: null, webauthnChallengeExpiresAt: null },
  });
  if (!s.webauthnChallenge || !s.webauthnChallengeExpiresAt || s.webauthnChallengeExpiresAt <= ctx.now())
    throw new AppError('validation_failed', 'no pending challenge', { credential: 'challenge_expired' });
  return s.webauthnChallenge;
}

/**
 * Registering a security key needs a fully verified session, except for a user who has no second factor yet
 * (first-time Super Admin enrolment, where the session is waiting for "mfa_setup").
 */
async function assertMayRegister(ctx: AppContext, userId: string, mfaVerified: boolean) {
  if (mfaVerified) return;
  const u = await ctx.sysDb.user.findUniqueOrThrow({
    where: { id: userId },
    select: { totpEnabledAt: true },
  });
  const keys = await ctx.sysDb.webauthnCredential.count({ where: { userId } });
  if (u.totpEnabledAt || keys > 0) throw new AppError('mfa_required');
}

export async function registrationOptions(
  ctx: AppContext,
  userId: string,
  sessionId: string,
  mfaVerified: boolean,
) {
  await assertMayRegister(ctx, userId, mfaVerified);
  const user = await ctx.sysDb.user.findUniqueOrThrow({ where: { id: userId }, include: { webauthn: true } });
  const opts = await generateRegistrationOptions({
    rpName: ctx.config.WEBAUTHN_RP_NAME,
    rpID: ctx.config.WEBAUTHN_RP_ID,
    userName: user.email,
    userDisplayName: user.name,
    userID: new TextEncoder().encode(user.id),
    attestationType: 'none',
    excludeCredentials: user.webauthn.map((c) => ({
      id: c.credentialId,
      transports: c.transports as AuthenticatorTransport[],
    })),
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    supportedAlgorithmIDs: [-7, -257],
  });
  await storeChallenge(ctx, sessionId, opts.challenge);
  return opts;
}

export async function registerKey(
  ctx: AppContext,
  userId: string,
  sessionId: string,
  mfaVerified: boolean,
  response: RegistrationResponseJSON,
  name: string,
  meta: RequestMeta,
): Promise<IssuedSession> {
  await assertMayRegister(ctx, userId, mfaVerified);
  const expectedChallenge = await takeChallenge(ctx, sessionId);
  let v;
  try {
    v = await verifyRegistrationResponse({
      response,
      expectedChallenge,
      expectedOrigin: ctx.config.PUBLIC_WEB_URL,
      expectedRPID: ctx.config.WEBAUTHN_RP_ID,
      requireUserVerification: true,
    });
  } catch (err) {
    ctx.log.warn({ err }, 'webauthn registration rejected');
    throw new AppError('validation_failed', 'registration rejected', { credential: 'invalid' });
  }
  if (!v.verified || !v.registrationInfo)
    throw new AppError('validation_failed', 'registration rejected', { credential: 'invalid' });
  const c = v.registrationInfo.credential;
  await ctx.sysDb.webauthnCredential.create({
    data: {
      userId,
      credentialId: c.id,
      publicKey: new Uint8Array(c.publicKey),
      counter: BigInt(c.counter),
      transports: c.transports ?? [],
      name,
    },
  });
  await audit(ctx.sysDb, ctx.log, {
    actorId: userId,
    actorType: 'user',
    action: 'auth.security_key_added',
    data: { name },
    ...meta,
  });
  // Enrolling a key also completes the second factor for this session.
  return reissue(ctx, sessionId, meta, { mfaVerified: true, mfaMethod: 'webauthn' });
}

export async function authenticationOptions(ctx: AppContext, userId: string, sessionId: string) {
  const creds = await ctx.sysDb.webauthnCredential.findMany({ where: { userId } });
  if (creds.length === 0) throw new AppError('conflict', 'no security key registered');
  const opts = await generateAuthenticationOptions({
    rpID: ctx.config.WEBAUTHN_RP_ID,
    allowCredentials: creds.map((c) => ({
      id: c.credentialId,
      transports: c.transports as AuthenticatorTransport[],
    })),
    userVerification: 'required',
  });
  await storeChallenge(ctx, sessionId, opts.challenge);
  return opts;
}

export async function authenticateKey(
  ctx: AppContext,
  userId: string,
  sessionId: string,
  response: AuthenticationResponseJSON,
  meta: RequestMeta,
): Promise<IssuedSession> {
  await ctx.limiter.hit('auth:mfa', userId);
  const expectedChallenge = await takeChallenge(ctx, sessionId);
  const cred = await ctx.sysDb.webauthnCredential.findFirst({ where: { userId, credentialId: response.id } });
  if (!cred) throw new AppError('validation_failed', 'unknown key', { credential: 'unknown' });
  let v;
  try {
    v = await verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin: ctx.config.PUBLIC_WEB_URL,
      expectedRPID: ctx.config.WEBAUTHN_RP_ID,
      requireUserVerification: true,
      credential: {
        id: cred.credentialId,
        publicKey: new Uint8Array(cred.publicKey),
        counter: Number(cred.counter),
        transports: cred.transports as AuthenticatorTransport[],
      },
    });
  } catch (err) {
    ctx.log.warn({ err }, 'webauthn assertion rejected');
    await audit(ctx.sysDb, ctx.log, {
      actorId: userId,
      actorType: 'user',
      action: 'auth.mfa_failed',
      data: { method: 'webauthn' },
      ...meta,
    });
    throw new AppError('validation_failed', 'assertion rejected', { credential: 'invalid' });
  }
  if (!v.verified) throw new AppError('validation_failed', 'assertion rejected', { credential: 'invalid' });
  await ctx.sysDb.webauthnCredential.update({
    where: { id: cred.id },
    data: { counter: BigInt(v.authenticationInfo.newCounter), lastUsedAt: ctx.now() },
  });
  await ctx.limiter.reset('auth:mfa', userId);
  await audit(ctx.sysDb, ctx.log, {
    actorId: userId,
    actorType: 'user',
    action: 'auth.mfa_verified',
    data: { method: 'webauthn' },
    ...meta,
  });
  return reissue(ctx, sessionId, meta, { mfaVerified: true, mfaMethod: 'webauthn' });
}
