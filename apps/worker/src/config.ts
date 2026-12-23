import { z } from 'zod';
import { GROWTH_SHAPE, checkGrowthConfig } from '@md/growth';

/** Worker environment. Refuses to start when a secret is missing or malformed. */
export const WorkerConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1).describe('md_app role (RLS): every job runs inside withTenant'),
  DATABASE_SYSTEM_URL: z
    .string()
    .min(1)
    .describe('md_system role: only the cross-tenant scans in maintenance.ts'),
  REDIS_URL: z.string().default('redis://localhost:6379'),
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
  /** Web origin: OAuth redirect URIs are ${PUBLIC_WEB_URL}/api/channels/callback (same value as the API uses). */
  PUBLIC_WEB_URL: z.url().default('http://localhost:3000'),
  /** Where platforms fetch media from (3.3 switches to presigned R2 URLs). */
  MEDIA_PUBLIC_BASE_URL: z.url().default('http://localhost:3000/demo-media/'),
  CONNECTORS_MODE: z.enum(['live', 'sandbox']).default('live'),
  SMTP_URL: z.string().optional(),
  MAIL_FROM: z.string().default('DigiSol MediaDispatch <no-reply@mediadispatch.local>'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  PUBLISH_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(8),
  QUEUE_PREFIX: z.string().default('md'),
  // Media Library storage (Cloudflare R2 in production, SeaweedFS S3 in development)
  S3_ENDPOINT: z.url().default('http://localhost:8333'),
  S3_PUBLIC_ENDPOINT: z.url().optional(),
  S3_REGION: z.string().default('auto'),
  S3_BUCKET: z.string().default('md-media'),
  S3_ACCESS_KEY_ID: z.string().min(1).default('mddevaccess'),
  S3_SECRET_ACCESS_KEY: z.string().min(1).default('mddevsecret-not-for-production'),
  CLAMD_HOST: z.string().default('127.0.0.1'),
  CLAMD_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
  /** headless Chromium for exports (chrome-headless-shell) */
  CHROMIUM_PATH: z.string().optional(),
  /** Content Credentials (C2PA) signer: PEM chain and PKCS#8 key. Development makes a throwaway test certificate. */
  C2PA_CERT_PEM: z.string().optional(),
  C2PA_KEY_PEM: z.string().optional(),
  /** self-hosted Piper/Kokoro voice service; unset = captions only (plus the English sandbox voice outside production) */
  TTS_URL: z.url().optional(),
  USD_XAF: z.coerce.number().min(100).max(2000).default(600),
  RENDER_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(2),
  MEDIA_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(4),
  ENGAGE_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  TRASH_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  GROWTH_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  ...GROWTH_SHAPE,
});
export type WorkerConfig = z.infer<typeof WorkerConfigSchema>;

export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const parsed = WorkerConfigSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(
      `Invalid configuration: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  const c = parsed.data;
  if (c.NODE_ENV === 'production') {
    if (c.CONNECTORS_MODE === 'sandbox')
      throw new Error('CONNECTORS_MODE=sandbox is not allowed in production');
    if (!c.SMTP_URL) throw new Error('SMTP_URL is required in production');
    if (!c.MEDIA_PUBLIC_BASE_URL.startsWith('https://'))
      throw new Error('MEDIA_PUBLIC_BASE_URL must be https in production');
    if (c.S3_SECRET_ACCESS_KEY === 'mddevsecret-not-for-production' || c.S3_ACCESS_KEY_ID === 'mddevaccess')
      throw new Error('S3 development keys are not allowed in production');
    if (!c.S3_ENDPOINT.startsWith('https://')) throw new Error('S3_ENDPOINT must be https in production');
    if (!c.C2PA_CERT_PEM || !c.C2PA_KEY_PEM)
      throw new Error(
        'C2PA_CERT_PEM and C2PA_KEY_PEM are required in production (AI media must carry Content Credentials)',
      );
  }
  if (!!c.C2PA_CERT_PEM !== !!c.C2PA_KEY_PEM) throw new Error('C2PA_CERT_PEM and C2PA_KEY_PEM go together');
  checkGrowthConfig(c);
  return c;
}

export function redisConnection(url: string) {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
    ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
    db: Number(u.pathname.slice(1) || 0),
    ...(u.protocol === 'rediss:' ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
  };
}
