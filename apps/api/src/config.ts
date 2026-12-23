import { z } from 'zod';
import { checkGrowthConfig, GROWTH_SHAPE } from '@md/growth';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

/** Environment schema. The process refuses to start when a required secret is missing or malformed. */
export const ConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  PUBLIC_WEB_URL: z.url().default('http://localhost:3000'),
  PUBLIC_API_URL: z.url().default('http://localhost:4000'),
  CORS_ORIGINS: z.string().default('http://localhost:3000'),
  DATABASE_URL: z.string().min(1).describe('md_app role, subject to RLS'),
  DATABASE_SYSTEM_URL: z
    .string()
    .min(1)
    .describe('md_system role, BYPASSRLS; auth lookups, workers, super admin'),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  /** 32-byte base64 master key for envelope encryption. In production it comes from a Docker secret, never the DB. */
  MASTER_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'MASTER_KEY must be 32 bytes, base64'),
  /** Retired master keys (comma-separated, base64) still readable during a key rotation; see runbook R7. */
  MASTER_KEY_PREVIOUS: z
    .string()
    .optional()
    .transform((v) =>
      v
        ? v
            .split(',')
            .map((k) => k.trim())
            .filter(Boolean)
        : [],
    )
    .refine(
      (ks) => ks.every((k) => Buffer.from(k, 'base64').length === 32),
      'MASTER_KEY_PREVIOUS keys must be 32 bytes, base64',
    ),
  /** 32+ byte secret for signing access tokens (HS256) and CSRF tokens. */
  JWT_SECRET: z.string().min(32),
  ACCESS_TOKEN_TTL_SEC: z.coerce.number().int().default(600),
  /** Absolute session lifetime from sign-in, in days; refreshing does not extend it. */
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  /** A session unused for this long ends and the person signs in again. */
  SESSION_IDLE_HOURS: z.coerce.number().int().min(1).max(720).default(72),
  COOKIE_SECURE: bool.default(true),
  COOKIE_DOMAIN: z.string().optional(),
  /** Development only: GET /api/auth/dev-login signs the browser in as this user, no password or MFA. */
  DEV_AUTO_LOGIN_EMAIL: z.string().optional(),
  TURNSTILE_SECRET: z.string().min(1),
  TURNSTILE_ENABLED: bool.default(true),
  SMTP_URL: z.string().optional(),
  MAIL_FROM: z.string().default('DigiSol MediaDispatch <no-reply@mediadispatch.local>'),
  WEBAUTHN_RP_ID: z.string().default('localhost'),
  WEBAUTHN_RP_NAME: z.string().default('DigiSol MediaDispatch'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TRUST_PROXY: z.coerce.number().int().min(0).default(1),
  HIBP_ENABLED: bool.default(false),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  MICROSOFT_CLIENT_ID: z.string().optional(),
  MICROSOFT_CLIENT_SECRET: z.string().optional(),
  MICROSOFT_TENANT: z.string().default('common'),
  FACEBOOK_APP_ID: z.string().optional(),
  FACEBOOK_APP_SECRET: z.string().optional(),
  // ---- Publishing (3.2)
  /** live: real platform APIs (credentials per platform, see .env.example). sandbox: in-process fakes (dev, E2E); refused in production. */
  CONNECTORS_MODE: z.enum(['live', 'sandbox']).default('live'),
  /** Where platforms fetch media from; 3.3 switches to presigned R2 URLs. */
  MEDIA_PUBLIC_BASE_URL: z.url().default('http://localhost:3000/demo-media/'),
  QUEUE_PREFIX: z.string().default('md'),
  // Media Library storage (Cloudflare R2 in production, SeaweedFS S3 in development). Uploads go straight from the
  // browser to storage with presigned PUTs; S3_PUBLIC_ENDPOINT is the address the browser uses.
  S3_ENDPOINT: z.url().default('http://localhost:8333'),
  S3_PUBLIC_ENDPOINT: z.url().optional(),
  S3_REGION: z.string().default('auto'),
  S3_BUCKET: z.string().default('md-media'),
  S3_ACCESS_KEY_ID: z.string().min(1).default('mddevaccess'),
  S3_SECRET_ACCESS_KEY: z.string().min(1).default('mddevsecret-not-for-production'),
  USD_XAF: z.coerce.number().min(100).max(2000).default(600),
  META_APP_SECRET: z.string().optional(),
  META_WEBHOOK_VERIFY_TOKEN: z.string().optional(),
  TELEGRAM_WEBHOOK_SECRET: z.string().optional(),
  TIKTOK_CLIENT_SECRET: z.string().optional(),
  // ---- Plan, engage, measure (3.4)
  /** sandbox: boosts are simulated, no money moves. live: real Meta ad spend; needs META_AD_ACCOUNT_ID and the CVO's written go-ahead. */
  ADS_MODE: z.enum(['live', 'sandbox']).default('sandbox'),
  META_AD_ACCOUNT_ID: z
    .string()
    .regex(/^act_\d+$/)
    .optional(),
  /** Chromium for PDF reports (worker). */
  PDF_CHROMIUM_PATH: z.string().optional(),
  /** self-hosted open voices (same value as the worker); unset = only the development voice outside production */
  TTS_URL: z.url().optional(),
  // ---- Super Admin console (3.6): hardware-key sign-in plus a network check
  /** cloudflare: a valid Cloudflare Access JWT is required; cidr: the client IP must be in ADMIN_ALLOWED_CIDRS; off: development only */
  ADMIN_ACCESS: z.enum(['cloudflare', 'cidr', 'off']).default('off'),
  CF_ACCESS_TEAM_DOMAIN: z.string().optional(),
  CF_ACCESS_AUD: z.string().optional(),
  ADMIN_ALLOWED_CIDRS: z.string().default(''),
  // ---- Billing, SMS, AI and SEO (3.5): modes, provider credentials, invoice details (see @md/growth)
  ...GROWTH_SHAPE,
});
export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const c = parsed.data;
  checkGrowthConfig(c);
  if (c.ADS_MODE === 'live' && !c.META_AD_ACCOUNT_ID)
    throw new Error('ADS_MODE=live needs META_AD_ACCOUNT_ID');
  if (c.ADMIN_ACCESS === 'cloudflare' && (!c.CF_ACCESS_TEAM_DOMAIN || !c.CF_ACCESS_AUD))
    throw new Error('ADMIN_ACCESS=cloudflare needs CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD');
  if (c.ADMIN_ACCESS === 'cidr' && !c.ADMIN_ALLOWED_CIDRS.trim())
    throw new Error('ADMIN_ACCESS=cidr needs ADMIN_ALLOWED_CIDRS');
  if (c.NODE_ENV === 'production') {
    if (c.DEV_AUTO_LOGIN_EMAIL) throw new Error('DEV_AUTO_LOGIN_EMAIL is not allowed in production');
    if (c.ADMIN_ACCESS === 'off')
      throw new Error('ADMIN_ACCESS=off is not allowed in production (use cloudflare or cidr)');
    if (c.S3_SECRET_ACCESS_KEY === 'mddevsecret-not-for-production' || c.S3_ACCESS_KEY_ID === 'mddevaccess')
      throw new Error('S3 development keys are not allowed in production');
    if (!(c.S3_PUBLIC_ENDPOINT ?? c.S3_ENDPOINT).startsWith('https://'))
      throw new Error('S3 endpoints must be https in production');
  }
  return c;
}
