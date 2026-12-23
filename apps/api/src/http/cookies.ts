import type { Response } from 'express';
import type { Config } from '../config.js';
import { hmac } from '../lib/crypto.js';
import type { IssuedSession } from '../services/auth.js';

export const CSRF_HEADER = 'x-csrf-token';

/**
 * Cookie names. Over HTTPS (COOKIE_SECURE) they carry the browser-enforced prefixes (ASVS 5.0 V3.3.1, V3.3.3):
 * `__Host-` (Secure, Path=/, no Domain: this host only) unless COOKIE_DOMAIN shares them, then `__Secure-`. The refresh
 * cookie is limited to /api/auth, which `__Host-` does not allow, so it is always `__Secure-`. Plain names are used
 * only on http://localhost during development and tests, where browsers refuse prefixed cookies.
 */
export function cookieNames(config: Pick<Config, 'COOKIE_SECURE' | 'COOKIE_DOMAIN'>) {
  if (!config.COOKIE_SECURE) return { access: 'md_at', refresh: 'md_rt', csrf: 'md_csrf', oauth: 'md_oauth' };
  const host = config.COOKIE_DOMAIN ? '__Secure-' : '__Host-';
  return {
    access: `${host}md_at`,
    refresh: '__Secure-md_rt',
    csrf: `${host}md_csrf`,
    oauth: '__Secure-md_oauth',
  };
}

export function csrfTokenFor(config: Config, sessionFamilyId: string): string {
  return hmac(config.JWT_SECRET, `csrf:${sessionFamilyId}`);
}

/** Sets the access (httpOnly), refresh (httpOnly, path-scoped) and CSRF (readable by the web app) cookies. */
export function setSessionCookies(res: Response, config: Config, s: IssuedSession): void {
  const base = { secure: config.COOKIE_SECURE, sameSite: 'lax' as const, domain: config.COOKIE_DOMAIN };
  const n = cookieNames(config);
  res.cookie(n.access, s.accessToken, {
    ...base,
    httpOnly: true,
    path: '/',
    maxAge: config.ACCESS_TOKEN_TTL_SEC * 1000,
  });
  res.cookie(n.refresh, s.refreshToken, {
    ...base,
    httpOnly: true,
    path: '/api/auth',
    expires: s.expiresAt,
  });
  res.cookie(n.csrf, csrfTokenFor(config, s.familyId), {
    ...base,
    httpOnly: false,
    path: '/',
    expires: s.expiresAt,
  });
}

export function clearSessionCookies(res: Response, config: Config): void {
  const base = { secure: config.COOKIE_SECURE, sameSite: 'lax' as const, domain: config.COOKIE_DOMAIN };
  const n = cookieNames(config);
  res.clearCookie(n.access, { ...base, path: '/' });
  res.clearCookie(n.refresh, { ...base, path: '/api/auth' });
  res.clearCookie(n.csrf, { ...base, path: '/' });
}
