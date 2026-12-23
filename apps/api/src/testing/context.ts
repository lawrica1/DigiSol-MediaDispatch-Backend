/** Builds an AppContext for tests and tooling: in-memory mailer, limiter and bot check, deterministic keys. */
import { randomBytes } from 'node:crypto';
import { createDb } from '@md/db';
import type { AppContext } from '../context.js';
import { ConfigSchema, type Config } from '../config.js';
import { createLogger } from '../logger.js';
import { KeyRing } from '../lib/crypto.js';
import { MemoryMailer } from '../lib/mailer.js';
import { DEFAULT_LIMITS, Limiter } from '../lib/rate-limit.js';
import { TokenSigner } from '../lib/jwt.js';
import { LocalBreachCheck } from '../lib/breach.js';
import type { BotCheck } from '../lib/turnstile.js';
import { EventEmitter } from 'node:events';
import {
  platformApps,
  type MediaPayload,
  type PlatformApps,
  type PublishPayload,
  type RenderPayload,
  type EngagePayload,
  type WebhookPayload,
  type GrowthPayload,
  type AdminPayload,
} from '@md/publishing';
import { buildProviders } from '@md/growth';
import { MemoryStorage } from '@md/media';

export class FakeBotCheck implements BotCheck {
  /** Token that passes; anything else fails (mirrors Turnstile's always-pass/always-fail test keys). */
  static readonly PASS = 'XXXX.DUMMY.TOKEN.XXXX';
  async verify(token: string | undefined): Promise<boolean> {
    return token === FakeBotCheck.PASS;
  }
}

/** Records queue additions instead of talking to Redis; tests run the worker steps directly. */
export class FakeQueue<T> {
  readonly jobs: { name: string; data: T; opts: { jobId?: string; delay?: number } | undefined }[] = [];
  async add(name: string, data: T, opts?: { jobId?: string; delay?: number }) {
    if (opts?.jobId && this.jobs.some((j) => j.opts?.jobId === opts.jobId)) return { id: opts.jobId };
    this.jobs.push({ name, data, opts });
    return { id: opts?.jobId ?? String(this.jobs.length) };
  }
  async remove(jobId: string) {
    const i = this.jobs.findIndex((j) => j.opts?.jobId === jobId);
    if (i >= 0) this.jobs.splice(i, 1);
    return i >= 0 ? 1 : 0;
  }
  async getJobCounts() {
    return { waiting: this.jobs.length, active: 0, delayed: 0, failed: 0, completed: 0 };
  }
  /** Removes and returns everything queued so far. */
  drain() {
    return this.jobs.splice(0, this.jobs.length);
  }
}

/** In-memory stand-in for the few Redis commands the API uses, with pub/sub for live events. */
export class FakeRedis {
  readonly store = new Map<string, string>();
  readonly bus = new EventEmitter();
  readonly published: { channel: string; message: string }[] = [];
  async get(k: string) {
    return this.store.get(k) ?? null;
  }
  async set(k: string, v: string, ..._args: unknown[]) {
    this.store.set(k, v);
    return 'OK' as const;
  }
  async del(...keys: string[]) {
    let n = 0;
    for (const k of keys) if (this.store.delete(k)) n++;
    return n;
  }
  async getdel(k: string) {
    const v = this.store.get(k) ?? null;
    this.store.delete(k);
    return v;
  }
  async publish(channel: string, message: string) {
    this.published.push({ channel, message });
    this.bus.emit('message', channel, message);
    return 1;
  }
  subscriber() {
    const subs = new Set<string>();
    const em = new EventEmitter();
    const relay = (ch: string, msg: string) => {
      if (subs.has(ch)) em.emit('message', ch, msg);
    };
    this.bus.on('message', relay);
    return {
      on: (ev: string, fn: (...a: never[]) => void) => {
        em.on(ev, fn as never);
        return undefined as never;
      },
      subscribe: async (ch: string) => {
        subs.add(ch);
        return subs.size;
      },
      unsubscribe: async (ch?: string) => {
        if (ch) subs.delete(ch);
        else subs.clear();
        return subs.size;
      },
      quit: async () => {
        this.bus.off('message', relay);
        return 'OK' as const;
      },
    };
  }
}

export interface TestContext extends AppContext {
  mailer: MemoryMailer;
  clock: { now: Date };
  fakeQueues: {
    publish: FakeQueue<PublishPayload>;
    webhooks: FakeQueue<WebhookPayload>;
    media: FakeQueue<MediaPayload>;
    render: FakeQueue<RenderPayload>;
    engage: FakeQueue<EngagePayload>;
    growth: FakeQueue<GrowthPayload>;
    admin: FakeQueue<AdminPayload>;
  };
  storage: MemoryStorage;
  fakeRedis: FakeRedis;
  apps: PlatformApps;
}

export async function testContext(
  over: Partial<Config> & { appUrl?: string; systemUrl?: string } = {},
): Promise<TestContext> {
  const config = ConfigSchema.parse({
    NODE_ENV: 'test',
    DATABASE_URL: over.appUrl ?? 'postgresql://md_app:x@localhost:5432/none',
    DATABASE_SYSTEM_URL: over.systemUrl ?? 'postgresql://md_system:x@localhost:5432/none',
    MASTER_KEY: randomBytes(32).toString('base64'),
    JWT_SECRET: randomBytes(32).toString('hex'),
    TURNSTILE_SECRET: 'test',
    COOKIE_SECURE: 'false',
    LOG_LEVEL: 'silent',
    ...Object.fromEntries(
      Object.entries(over)
        .filter(([k]) => k !== 'appUrl' && k !== 'systemUrl')
        .map(([k, v]) => [k, String(v)]),
    ),
  });
  const clock = { now: new Date() };
  const fakeQueues = {
    publish: new FakeQueue<PublishPayload>(),
    webhooks: new FakeQueue<WebhookPayload>(),
    media: new FakeQueue<MediaPayload>(),
    render: new FakeQueue<RenderPayload>(),
    engage: new FakeQueue<EngagePayload>(),
    growth: new FakeQueue<GrowthPayload>(),
    admin: new FakeQueue<AdminPayload>(),
  };
  const fakeRedis = new FakeRedis();
  return {
    config,
    log: createLogger('silent'),
    db: createDb({ url: config.DATABASE_URL, max: 5 }),
    sysDb: createDb({ url: config.DATABASE_SYSTEM_URL, max: 5 }),
    keys: new KeyRing(config.MASTER_KEY, config.MASTER_KEY_PREVIOUS),
    mailer: new MemoryMailer(),
    bot: new FakeBotCheck(),
    limiter: new Limiter({
      ...DEFAULT_LIMITS,
      'auth:ip': { points: 10_000, duration: 60 },
      'api:user': { points: 10_000, duration: 60 },
    }),
    tokens: new TokenSigner(config.JWT_SECRET, config.ACCESS_TOKEN_TTL_SEC),
    breach: new LocalBreachCheck(),
    oauth: {},
    clock,
    now: () => clock.now,
    fakeQueues,
    fakeRedis,
    queues: fakeQueues as unknown as AppContext['queues'],
    storage: new MemoryStorage(),
    redis: fakeRedis as unknown as AppContext['redis'],
    subscriber: () => fakeRedis.subscriber() as unknown as ReturnType<AppContext['subscriber']>,
    apps: platformApps({ NODE_ENV: 'test' }, config.CONNECTORS_MODE, config.PUBLIC_WEB_URL),
    growth: buildProviders(config, {
      store: { get: (k) => fakeRedis.get(k), set: (k, v) => fakeRedis.set(k, v) },
      checkoutBase: `${config.PUBLIC_WEB_URL}/en/billing/sandbox-checkout`,
      now: () => clock.now.getTime(),
    }),
  };
}
