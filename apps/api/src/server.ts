import { Redis } from 'ioredis';
import { createDb } from '@md/db';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { KeyRing } from './lib/crypto.js';
import { MemoryMailer, QueueMailer, SmtpMailer } from './lib/mailer.js';
import { bootApps, credentialEnv } from '@md/admin';
import { createQueues, platformApps } from '@md/publishing';
import { buildProviders } from '@md/growth';
import { S3Storage } from '@md/media';
import { DEFAULT_LIMITS, Limiter } from './lib/rate-limit.js';
import { TokenSigner } from './lib/jwt.js';
import { AllowAllBotCheck, TurnstileBotCheck } from './lib/turnstile.js';
import { HibpBreachCheck, LocalBreachCheck } from './lib/breach.js';
import type { AppContext } from './context.js';
import { providersFromConfig } from './services/oauth.js';

const config = loadConfig();
const log = createLogger(config.LOG_LEVEL);

if (config.NODE_ENV === 'production') {
  if (!config.TURNSTILE_ENABLED) throw new Error('TURNSTILE_ENABLED=false is not allowed in production');
  if (!config.COOKIE_SECURE) throw new Error('COOKIE_SECURE=false is not allowed in production');
  if (!config.SMTP_URL) throw new Error('SMTP_URL is required in production');
}

const redis = new Redis(config.REDIS_URL, {
  maxRetriesPerRequest: 2,
  enableOfflineQueue: false,
  lazyConnect: false,
});
redis.on('error', (err) => log.error({ err }, 'redis error'));
// BullMQ needs its own connection that waits for Redis instead of failing commands.
const queueRedis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
queueRedis.on('error', (err) => log.error({ err }, 'queue redis error'));
const queues = createQueues(queueRedis, config.QUEUE_PREFIX);
const subscribers = new Set<Redis>();
const directMailer = config.SMTP_URL
  ? new SmtpMailer(config.SMTP_URL, config.MAIL_FROM, log)
  : new MemoryMailer();

const sysDb = createDb({ url: config.DATABASE_SYSTEM_URL, max: 10 });
const keys = new KeyRing(config.MASTER_KEY, config.MASTER_KEY_PREVIOUS);
// Connector app credentials: console values (Super Admin › Platform App Credentials) ahead of the environment.
const buildApps = async () =>
  platformApps(
    {
      ...process.env,
      ...credentialEnv(
        await sysDb.platformCredential.findMany({ select: { key: true, valueEnc: true } }),
        (b, c) => keys.openPlatform(b, c),
        (key, err) => log.error({ key, err }, 'platform credential does not open'),
      ),
    },
    config.CONNECTORS_MODE,
    config.PUBLIC_WEB_URL,
  );
const apps = await bootApps(
  buildApps,
  () => platformApps(process.env, config.CONNECTORS_MODE, config.PUBLIC_WEB_URL),
  { everyMs: 5 * 60_000, onError: (err) => log.error({ err }, 'connector credentials could not be loaded') },
);

const ctx: AppContext = {
  config,
  log,
  db: createDb({ url: config.DATABASE_URL, max: 20 }),
  sysDb,
  keys,
  mailer: new QueueMailer(queues, directMailer, log),
  bot: config.TURNSTILE_ENABLED ? new TurnstileBotCheck(config.TURNSTILE_SECRET) : new AllowAllBotCheck(),
  limiter: new Limiter(DEFAULT_LIMITS, redis),
  tokens: new TokenSigner(config.JWT_SECRET, config.ACCESS_TOKEN_TTL_SEC),
  breach: new LocalBreachCheck(config.HIBP_ENABLED ? new HibpBreachCheck() : undefined),
  oauth: providersFromConfig(config),
  now: () => new Date(),
  queues,
  storage: new S3Storage({
    endpoint: config.S3_ENDPOINT,
    region: config.S3_REGION,
    bucket: config.S3_BUCKET,
    accessKeyId: config.S3_ACCESS_KEY_ID,
    secretAccessKey: config.S3_SECRET_ACCESS_KEY,
    ...(config.S3_PUBLIC_ENDPOINT ? { publicEndpoint: config.S3_PUBLIC_ENDPOINT } : {}),
  }),
  redis,
  subscriber: () => {
    const sub = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
    sub.on('error', (err) => log.warn({ err }, 'live events subscriber error'));
    sub.on('end', () => subscribers.delete(sub));
    subscribers.add(sub);
    return sub;
  },
  // OAuth redirect on the web origin: the edge routes /api there, so the session cookie is first-party.
  apps,
  // Sandbox payment records live in Redis so the worker's reconciliation sees what the API created.
  growth: buildProviders(config, {
    store: { get: (k) => redis.get(k), set: (k, v, ttl) => redis.set(k, v, 'EX', ttl) },
    checkoutBase: `${config.PUBLIC_WEB_URL}/en/billing/sandbox-checkout`,
  }),
};

const server = createApp(ctx).listen(config.PORT, () =>
  log.info({ port: config.PORT }, 'MediaDispatch API listening'),
);
server.headersTimeout = 30_000;
server.requestTimeout = 60_000;

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  log.info({ signal }, 'shutting down');
  server.close();
  await Promise.allSettled([
    ctx.db.$disconnect(),
    ctx.sysDb.$disconnect(),
    queues.close(),
    ...[...subscribers].map((s) => s.quit()),
  ]);
  await Promise.allSettled([redis.quit(), queueRedis.quit()]);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
