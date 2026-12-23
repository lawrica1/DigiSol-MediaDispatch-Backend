import request from 'supertest';
import type { Express } from 'express';
import { createTestDatabase, type TestDatabase } from '@md/db/testing';
import { seed, type SeedResult } from '@md/db/seed';
import { createDb } from '@md/db';
import { createApp } from '../src/app.js';
import { testContext, type TestContext } from '../src/testing/context.js';
import { base32Decode, totp } from '../src/lib/totp.js';

export const SEED_PASSWORD = 'Seeded-Demo-Pass-2026';
export const ORIGIN = 'http://localhost:3000';

export interface Harness {
  db: TestDatabase;
  ctx: TestContext;
  app: Express;
  seed: SeedResult;
}

export async function harness(over: Record<string, string> = {}): Promise<Harness> {
  const db = await createTestDatabase();
  const sys = createDb({ url: db.systemUrl });
  const s = await seed(sys, { SEED_PASSWORD });
  await sys.$disconnect();
  const ctx = await testContext({ appUrl: db.appUrl, systemUrl: db.systemUrl, ...over });
  return { db, ctx, app: createApp(ctx), seed: s };
}

export async function closeHarness(h: Harness | undefined): Promise<void> {
  if (!h) return;
  await h.ctx.db.$disconnect();
  await h.ctx.sysDb.$disconnect();
  await h.db.drop();
}

/** A browser-like client: keeps cookies, sends Origin and the CSRF header from the md_csrf cookie. */
export class Browser {
  readonly agent: ReturnType<typeof request.agent>;
  workspaceId: string | undefined;
  constructor(app: Express) {
    this.agent = request.agent(app);
  }
  #csrf = '';
  #jar = new Map<string, string>();
  /** Cookie header for raw HTTP clients (e.g. an SSE stream). */
  cookieHeader(): string {
    return [...this.#jar]
      .filter(([, v]) => v)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }
  csrf(): string {
    return this.#csrf;
  }
  #h(r: request.Test): request.Test {
    r.set('Origin', ORIGIN).set('x-csrf-token', this.#csrf);
    r.on('response', (res: { headers: Record<string, string[] | string | undefined> }) => {
      const sc = res.headers['set-cookie'];
      for (const c of Array.isArray(sc) ? sc : sc ? [sc] : []) {
        const kv = /^([^=]+)=([^;]*)/.exec(c);
        if (kv) this.#jar.set(kv[1]!, kv[2]!);
        const m = /^md_csrf=([^;]*)/.exec(c);
        if (m) this.#csrf = m[1] ?? '';
      }
    });
    if (this.workspaceId) r.set('x-workspace-id', this.workspaceId);
    return r;
  }
  get(path: string) {
    return this.#h(this.agent.get(path));
  }
  post(path: string, body?: object) {
    return this.#h(this.agent.post(path)).send(body ?? {});
  }
  patch(path: string, body?: object) {
    return this.#h(this.agent.patch(path)).send(body ?? {});
  }
  put(path: string, body?: object) {
    return this.#h(this.agent.put(path)).send(body ?? {});
  }
  delete(path: string) {
    return this.#h(this.agent.delete(path));
  }
}

export function totpNow(secretB32: string, ctx: TestContext): string {
  return totp(base32Decode(secretB32), ctx.clock.now.getTime());
}

/** Signs in a seeded demo user; for MFA-required roles it also enrols TOTP so the session is fully verified. */
export async function signIn(h: Harness, email: string): Promise<Browser> {
  const b = new Browser(h.app);
  const r = await b.post('/api/auth/login', { email, password: SEED_PASSWORD }).expect(200);
  if (r.body.next === 'mfa_setup') {
    const setup = await b.post('/api/auth/totp/setup').expect(200);
    await b.post('/api/auth/totp/enable', { code: totpNow(setup.body.secret, h.ctx) }).expect(200);
    (b as Browser & { totpSecret?: string }).totpSecret = setup.body.secret;
  }
  return b;
}

export function tokenFrom(text: string, param = 'token'): string {
  const m = new RegExp(`${param}=([A-Za-z0-9_-]+)`).exec(text);
  if (!m?.[1]) throw new Error('no token in mail');
  return m[1];
}
