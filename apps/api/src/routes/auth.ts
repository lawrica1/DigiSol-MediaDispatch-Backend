import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { AppError, PASSWORD_MAX, PASSWORD_MIN } from '@md/core';
import type { AppContext } from '../context.js';
import { authenticate, meta, requireMfa } from '../http/middleware/core.js';
import { clearSessionCookies, cookieNames, setSessionCookies } from '../http/cookies.js';
import { route } from '../openapi/route.js';
import * as auth from '../services/auth.js';
import * as webauthn from '../services/webauthn.js';
import * as oauth from '../services/oauth.js';

const Email = z.string().trim().toLowerCase().pipe(z.email().max(254));
const Password = z.string().min(PASSWORD_MIN).max(PASSWORD_MAX);
const Turnstile = z.string().max(2048).optional();
const Token = z.string().min(20).max(200);

const SessionOut = z
  .object({
    next: z.enum(['done', 'mfa', 'mfa_setup']),
    tenantId: z.string().nullable(),
    accessToken: z.string().optional(),
    refreshToken: z.string().optional(),
  })
  .openapi('SessionResult');

/** Desktop (Tauri) and API clients ask for tokens in the body with X-Client: desktop; browsers only get cookies. */
function wantsBodyTokens(req: Request): boolean {
  return req.get('x-client') === 'desktop';
}

export function authRouter(ctx: AppContext): Router {
  const r = Router();
  const P = '/api/auth';

  const respond = (req: Request, res: Response, s: auth.IssuedSession) => {
    setSessionCookies(res, ctx.config, s);
    return {
      next: s.next,
      tenantId: s.tenantId ?? null,
      ...(wantsBodyTokens(req) ? { accessToken: s.accessToken } : {}),
    };
  };

  route(r, P, {
    method: 'post',
    path: '/signup',
    summary: 'Create an account, an organisation (tenant) and its first workspace',
    tags: ['Auth'],
    auth: false,
    body: z.object({
      email: Email,
      password: Password,
      name: z.string().trim().min(1).max(120),
      organisation: z.string().trim().min(2).max(120),
      locale: z.enum(['en', 'fr']).default('en'),
      turnstileToken: Turnstile,
    }),
    status: 202,
    handler: async ({ body }, req) => {
      await auth.signUp(ctx, body, meta(req));
    },
  });

  route(r, P, {
    method: 'post',
    path: '/verify-email',
    summary: 'Confirm an email address with the emailed token',
    tags: ['Auth'],
    auth: false,
    body: z.object({ token: Token }),
    handler: async ({ body }, req) => auth.verifyEmail(ctx, body.token, meta(req)),
  });

  route(r, P, {
    method: 'post',
    path: '/login',
    summary: 'Sign in with email and password',
    tags: ['Auth'],
    auth: false,
    body: z.object({
      email: Email,
      password: z.string().min(1).max(PASSWORD_MAX),
      turnstileToken: Turnstile,
    }),
    response: SessionOut,
    handler: async ({ body }, req, res) => respond(req, res, await auth.login(ctx, body, meta(req))),
  });

  route(r, P, {
    method: 'post',
    path: '/magic-link',
    summary: 'Email a one-time sign-in link (always 202)',
    tags: ['Auth'],
    auth: false,
    body: z.object({ email: Email, turnstileToken: Turnstile }),
    status: 202,
    handler: async ({ body }, req) => auth.requestMagicLink(ctx, body.email, body.turnstileToken, meta(req)),
  });

  route(r, P, {
    method: 'post',
    path: '/magic-link/consume',
    summary: 'Sign in with a magic-link token',
    tags: ['Auth'],
    auth: false,
    body: z.object({ token: Token }),
    response: SessionOut,
    handler: async ({ body }, req, res) =>
      respond(req, res, await auth.consumeMagicLink(ctx, body.token, meta(req))),
  });

  route(r, P, {
    method: 'post',
    path: '/password/forgot',
    summary: 'Email a password reset link (always 202)',
    tags: ['Auth'],
    auth: false,
    body: z.object({ email: Email, turnstileToken: Turnstile }),
    status: 202,
    handler: async ({ body }, req) =>
      auth.requestPasswordReset(ctx, body.email, body.turnstileToken, meta(req)),
  });

  route(r, P, {
    method: 'post',
    path: '/password/reset',
    summary: 'Set a new password with a reset token; signs out every device',
    tags: ['Auth'],
    auth: false,
    body: z.object({ token: Token, password: Password }),
    handler: async ({ body }, req, res) => {
      await auth.resetPassword(ctx, body.token, body.password, meta(req));
      clearSessionCookies(res, ctx.config);
    },
  });

  route(r, P, {
    method: 'post',
    path: '/refresh',
    summary: 'Rotate the refresh token and get a new access token',
    tags: ['Auth'],
    auth: false,
    body: z.object({ refreshToken: z.string().max(200).optional() }),
    response: SessionOut,
    handler: async ({ body }, req, res) => {
      const token =
        (req.cookies?.[cookieNames(ctx.config).refresh] as string | undefined) ?? body.refreshToken;
      if (!token) throw new AppError('unauthenticated');
      try {
        const s = await auth.refresh(ctx, token, meta(req));
        const out = respond(req, res, s);
        return wantsBodyTokens(req) ? { ...out, refreshToken: s.refreshToken } : out;
      } catch (e) {
        clearSessionCookies(res, ctx.config);
        throw e;
      }
    },
  });

  // Endpoints below need a session (possibly with MFA still pending).
  const authed = authenticate(ctx);

  route(r, P, {
    method: 'post',
    path: '/logout',
    summary: 'Sign out this device',
    tags: ['Auth'],
    middleware: [authed],
    handler: async (_i, req, res) => {
      await auth.logout(ctx, req.auth!.sid, req.auth!.sub, meta(req));
      clearSessionCookies(res, ctx.config);
    },
  });

  route(r, P, {
    method: 'post',
    path: '/mfa/verify',
    summary: 'Complete sign-in with an authenticator or recovery code',
    tags: ['Auth'],
    middleware: [authed],
    body: z.object({ code: z.string().trim().min(6).max(20) }),
    response: SessionOut,
    handler: async ({ body }, req, res) =>
      respond(req, res, await auth.verifyMfa(ctx, req.auth!.sub, req.auth!.sid, body.code, meta(req))),
  });

  route(r, P, {
    method: 'post',
    path: '/totp/setup',
    summary: 'Start authenticator-app setup (returns the secret and otpauth URI)',
    tags: ['Auth'],
    middleware: [authed],
    response: z.object({ secret: z.string(), uri: z.string() }),
    handler: async (_i, req) => {
      // A pending session may set up TOTP only when setup is what it is waiting for (or the user has none yet).
      return auth.startTotpSetup(ctx, req.auth!.sub);
    },
  });

  route(r, P, {
    method: 'post',
    path: '/totp/enable',
    summary: 'Confirm the first code, enable 2FA and receive recovery codes (shown once)',
    tags: ['Auth'],
    middleware: [authed],
    body: z.object({ code: z.string().regex(/^\d{6}$/) }),
    response: z.object({ recoveryCodes: z.array(z.string()), next: z.enum(['done', 'mfa', 'mfa_setup']) }),
    handler: async ({ body }, req, res) => {
      const { recoveryCodes, session } = await auth.enableTotp(
        ctx,
        req.auth!.sub,
        req.auth!.sid,
        body.code,
        meta(req),
      );
      setSessionCookies(res, ctx.config, session);
      return { recoveryCodes, next: session.next };
    },
  });

  route(r, P, {
    method: 'post',
    path: '/password/change',
    summary: 'Change password; signs out other devices',
    tags: ['Auth'],
    middleware: [authed, requireMfa()],
    body: z.object({ currentPassword: z.string().min(1).max(PASSWORD_MAX), newPassword: Password }),
    handler: async ({ body }, req) =>
      auth.changePassword(
        ctx,
        req.auth!.sub,
        req.auth!.sid,
        body.currentPassword,
        body.newPassword,
        meta(req),
      ),
  });

  route(r, P, {
    method: 'post',
    path: '/switch-tenant',
    summary: 'Switch the active organisation',
    tags: ['Auth'],
    middleware: [authed, requireMfa()],
    body: z.object({ tenantId: z.uuid() }),
    response: SessionOut,
    handler: async ({ body }, req, res) =>
      respond(req, res, await auth.switchTenant(ctx, req.auth!.sid, req.auth!.sub, body.tenantId, meta(req))),
  });

  // Security keys (WebAuthn / passkeys). Mandatory second factor for the Super Admin console.
  route(r, P, {
    method: 'post',
    path: '/webauthn/register/options',
    summary: 'Start registering a security key',
    tags: ['Auth'],
    middleware: [authed],
    response: z.record(z.string(), z.unknown()),
    handler: async (_i, req) =>
      (await webauthn.registrationOptions(
        ctx,
        req.auth!.sub,
        req.auth!.sid,
        req.auth!.mfa,
      )) as unknown as Record<string, unknown>,
  });
  route(r, P, {
    method: 'post',
    path: '/webauthn/register/verify',
    summary: 'Finish registering a security key',
    tags: ['Auth'],
    middleware: [authed],
    body: z.object({
      name: z.string().trim().min(1).max(60).default('Security key'),
      response: z.record(z.string(), z.unknown()),
    }),
    response: SessionOut,
    handler: async ({ body }, req, res) =>
      respond(
        req,
        res,
        await webauthn.registerKey(
          ctx,
          req.auth!.sub,
          req.auth!.sid,
          req.auth!.mfa,
          body.response as never,
          body.name,
          meta(req),
        ),
      ),
  });
  route(r, P, {
    method: 'post',
    path: '/webauthn/login/options',
    summary: 'Get a challenge to sign in with a security key',
    tags: ['Auth'],
    middleware: [authed],
    response: z.record(z.string(), z.unknown()),
    handler: async (_i, req) =>
      (await webauthn.authenticationOptions(ctx, req.auth!.sub, req.auth!.sid)) as unknown as Record<
        string,
        unknown
      >,
  });
  route(r, P, {
    method: 'post',
    path: '/webauthn/login/verify',
    summary: 'Complete sign-in with a security key',
    tags: ['Auth'],
    middleware: [authed],
    body: z.object({ response: z.record(z.string(), z.unknown()) }),
    response: SessionOut,
    handler: async ({ body }, req, res) =>
      respond(
        req,
        res,
        await webauthn.authenticateKey(ctx, req.auth!.sub, req.auth!.sid, body.response as never, meta(req)),
      ),
  });

  // Social sign-in
  const Provider = z.object({ provider: z.enum(['google', 'microsoft', 'facebook']) });
  route(r, P, {
    method: 'get',
    path: '/oauth/providers',
    summary: 'Social sign-in providers available on this server',
    tags: ['Auth'],
    auth: false,
    response: z.array(z.enum(['google', 'microsoft', 'facebook'])),
    handler: async () => Object.keys(ctx.oauth) as oauth.ProviderId[],
  });
  route(r, P, {
    method: 'get',
    path: '/oauth/:provider/start',
    summary: 'Redirect to the provider (PKCE, state, nonce)',
    tags: ['Auth'],
    auth: false,
    params: Provider,
    handler: async ({ params }, _req, res) => {
      const s = await oauth.start(ctx, ctx.oauth, params.provider);
      res.cookie(cookieNames(ctx.config).oauth, s.stateCookie, {
        httpOnly: true,
        secure: ctx.config.COOKIE_SECURE,
        sameSite: 'lax',
        path: '/api/auth/oauth',
        maxAge: 600_000,
      });
      res.redirect(302, s.url);
    },
  });
  route(r, P, {
    method: 'get',
    path: '/oauth/:provider/callback',
    summary: 'Provider callback; redirects back to the web app',
    tags: ['Auth'],
    auth: false,
    params: Provider,
    query: z.object({
      code: z.string().max(2048).optional(),
      state: z.string().max(200).optional(),
      error: z.string().max(200).optional(),
    }),
    handler: async ({ params, query }, req, res) => {
      const web = ctx.config.PUBLIC_WEB_URL;
      res.clearCookie(cookieNames(ctx.config).oauth, { path: '/api/auth/oauth' });
      try {
        const out = await oauth.callback(
          ctx,
          ctx.oauth,
          params.provider,
          query,
          req.cookies?.[cookieNames(ctx.config).oauth] as string | undefined,
          meta(req),
        );
        if (out.kind === 'session') {
          setSessionCookies(res, ctx.config, out.session);
          return res.redirect(302, `${web}/auth/callback?next=${out.session.next}`);
        }
        if (out.kind === 'signup')
          return res.redirect(
            302,
            `${web}/signup?${new URLSearchParams({ email: out.email, name: out.name ?? '', from: params.provider })}`,
          );
        return res.redirect(
          302,
          `${web}/login?${new URLSearchParams({ error: 'oauth_link_required', from: params.provider })}`,
        );
      } catch (e) {
        ctx.log.warn({ err: e, provider: params.provider }, 'oauth callback failed');
        return res.redirect(302, `${web}/login?error=oauth_failed`);
      }
    },
  });

  // Development only (config refuses it in production): sign in as DEV_AUTO_LOGIN_EMAIL with no password or MFA.
  const devEmail = ctx.config.NODE_ENV !== 'production' ? ctx.config.DEV_AUTO_LOGIN_EMAIL : undefined;
  if (devEmail) {
    r.get(`${P}/dev-login`, async (req, res) => {
      const user = await ctx.sysDb.user.findUnique({ where: { email: auth.normaliseEmail(devEmail) } });
      if (!user) throw new AppError('not_found', `DEV_AUTO_LOGIN_EMAIL user ${devEmail}`);
      setSessionCookies(
        res,
        ctx.config,
        await auth.issueSession(ctx, user, meta(req), { mfaVerified: true }),
      );
      const to = typeof req.query.returnTo === 'string' ? req.query.returnTo : '';
      res.redirect(302, /^\/(en|fr)(\/|$)/.test(to) && !to.includes('\\') ? to : '/en/dashboard');
    });
  }

  return r;
}
