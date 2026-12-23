import { jwtVerify, SignJWT } from 'jose';

export interface AccessClaims {
  /** user id */
  sub: string;
  /** session id */
  sid: string;
  /** active tenant id, absent for a user with no membership */
  tid?: string | undefined;
  /** second factor completed for this session */
  mfa: boolean;
  /** platform super admin */
  sa: boolean;
  /** second factor was a hardware security key (WebAuthn); required for the Super Admin console */
  hk?: boolean | undefined;
}

const ISSUER = 'md-api';
const AUDIENCE = 'md-web';

export class TokenSigner {
  readonly #key: Uint8Array;
  constructor(
    secret: string,
    private readonly ttlSec: number,
  ) {
    this.#key = new TextEncoder().encode(secret);
  }

  sign(c: AccessClaims): Promise<string> {
    const payload: Record<string, unknown> = { sid: c.sid, mfa: c.mfa, sa: c.sa };
    if (c.hk) payload.hk = true;
    if (c.tid) payload.tid = c.tid;
    return new SignJWT(payload)
      .setProtectedHeader({ alg: 'HS256', typ: 'at+jwt' })
      .setSubject(c.sub)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${this.ttlSec}s`)
      .sign(this.#key);
  }

  /** Returns claims or null for any invalid, expired or tampered token. */
  async verify(token: string): Promise<AccessClaims | null> {
    try {
      const { payload } = await jwtVerify(token, this.#key, {
        issuer: ISSUER,
        audience: AUDIENCE,
        algorithms: ['HS256'],
      });
      if (typeof payload.sub !== 'string' || typeof payload.sid !== 'string') return null;
      return {
        sub: payload.sub,
        sid: payload.sid,
        tid: typeof payload.tid === 'string' ? payload.tid : undefined,
        mfa: payload.mfa === true,
        sa: payload.sa === true,
        ...(payload.hk === true ? { hk: true } : {}),
      };
    } catch {
      return null;
    }
  }
}
