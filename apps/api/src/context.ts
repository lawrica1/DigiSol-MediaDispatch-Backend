import type { Db } from '@md/db';
import type { Config } from './config.js';
import type { Logger } from './logger.js';
import type { KeyRing } from './lib/crypto.js';
import type { Mailer } from './lib/mailer.js';
import type { BotCheck } from './lib/turnstile.js';
import type { Limiter } from './lib/rate-limit.js';
import type { TokenSigner } from './lib/jwt.js';
import type { PasswordBreachCheck } from './lib/breach.js';
import type { OAuthProvider, ProviderId } from './services/oauth.js';
import type { PlatformApps, Queues } from '@md/publishing';
import type { Redis } from 'ioredis';
import type { Storage } from '@md/media';
import type { Providers } from '@md/growth';

/** Dependencies shared by routes and services (constructed once in server.ts, replaced with fakes in tests). */
export interface AppContext {
  config: Config;
  log: Logger;
  /** md_app role: every tenant query goes through withTenant() and RLS. */
  db: Db;
  /** md_system role (BYPASSRLS): only auth lookups, webhook intake, workers and Super Admin. */
  sysDb: Db;
  keys: KeyRing;
  mailer: Mailer;
  bot: BotCheck;
  limiter: Limiter;
  tokens: TokenSigner;
  breach: PasswordBreachCheck;
  /** social sign-in providers that have credentials configured */
  oauth: Partial<Record<ProviderId, OAuthProvider>>;
  now: () => Date;
  /** Publishing (3.2): queues trigger the worker; Redis holds OAuth state and carries live events. */
  queues: Pick<Queues, 'publish' | 'webhooks' | 'media' | 'render' | 'engage' | 'growth' | 'admin'>;
  /** Media Library storage (3.3): presigned uploads and downloads; the API never streams file bodies. */
  storage: Storage;
  redis: Pick<Redis, 'get' | 'set' | 'del' | 'publish' | 'getdel'>;
  /** Creates a dedicated subscriber connection for live events (SSE). */
  subscriber: () => Pick<Redis, 'subscribe' | 'on' | 'quit' | 'unsubscribe'>;
  apps: PlatformApps;
  /** Payments, SMS, AI and SEO providers (3.5), sandbox or live per mode. */
  growth: Providers;
}
