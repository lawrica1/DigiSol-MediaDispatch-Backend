/**
 * Platform developer-app credentials (Super Admin › Platform App Credentials). Values set in the console are
 * sealed with the master key and take precedence over the environment, so a rotated secret does not need a
 * redeploy. Only the last four characters are ever shown again.
 */
export interface CredentialSpec {
  key: string;
  /** environment variable the value stands in for */
  env: string;
  platform: string;
  secret: boolean;
}

const pair = (
  platform: string,
  prefix: string,
  idEnv: string,
  secretEnv: string,
  idName = 'app_id',
  secretName = 'app_secret',
): CredentialSpec[] => [
  { key: `${prefix}.${idName}`, env: idEnv, platform, secret: false },
  { key: `${prefix}.${secretName}`, env: secretEnv, platform, secret: true },
];

export const PLATFORM_CREDENTIALS: readonly CredentialSpec[] = [
  ...pair('Meta (Facebook, Instagram, WhatsApp)', 'meta', 'META_APP_ID', 'META_APP_SECRET'),
  ...pair('Threads', 'threads', 'THREADS_APP_ID', 'THREADS_APP_SECRET'),
  ...pair('X', 'x', 'X_CLIENT_ID', 'X_CLIENT_SECRET', 'client_id', 'client_secret'),
  ...pair(
    'LinkedIn',
    'linkedin',
    'LINKEDIN_CLIENT_ID',
    'LINKEDIN_CLIENT_SECRET',
    'client_id',
    'client_secret',
  ),
  ...pair('TikTok', 'tiktok', 'TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET', 'client_key', 'client_secret'),
  ...pair(
    'Google (YouTube, Business Profile)',
    'google',
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'client_id',
    'client_secret',
  ),
  ...pair('Pinterest', 'pinterest', 'PINTEREST_APP_ID', 'PINTEREST_APP_SECRET'),
  ...pair('Telegram', 'telegram', 'TELEGRAM_BOT_USERNAME', 'TELEGRAM_BOT_TOKEN', 'bot_username', 'bot_token'),
];

export const credentialSpec = (key: string): CredentialSpec | undefined =>
  PLATFORM_CREDENTIALS.find((c) => c.key === key);

/** Seal context binds a stored value to its key, so a value copied to another row does not open. */
export const credentialContext = (key: string): string => `platform-credential:${key}`;

export const last4 = (value: string): string => (value.length <= 4 ? '••••' : value.slice(-4));

/**
 * Environment overrides from stored credentials: rows whose key is in the catalog, opened with `open`.
 * A row that fails to open is skipped (and reported through onError) so one bad row never stops the platform.
 */
export function credentialEnv(
  rows: readonly { key: string; valueEnc: Uint8Array }[],
  open: (packed: Uint8Array, context: string) => string,
  onError: (key: string, err: unknown) => void = () => undefined,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const r of rows) {
    const spec = credentialSpec(r.key);
    if (!spec) continue;
    try {
      env[spec.env] = open(r.valueEnc, credentialContext(r.key));
    } catch (err) {
      onError(r.key, err);
    }
  }
  return env;
}

/** Structural view of the connector app registry (PlatformApps in @md/publishing). */
interface AppsLike<A, C, M> {
  mode: string;
  available(): string[];
  app(p: never): A | undefined;
  context(p: never, media: M): C;
}

/**
 * Keeps a connector app registry current with console-set credentials: the registry is rebuilt every
 * `everyMs` (and on demand with refresh()), so a rotated secret applies within minutes without a redeploy.
 * A failed rebuild keeps the last good registry.
 */
export function refreshingApps<T extends AppsLike<unknown, unknown, unknown>>(
  initial: T,
  rebuild: () => Promise<T>,
  everyMs: number,
  onError: (err: unknown) => void,
): T & { refresh(): Promise<void>; stop(): void } {
  let current = initial;
  const refresh = async () => {
    try {
      current = await rebuild();
    } catch (err) {
      onError(err);
    }
  };
  const timer = everyMs > 0 ? setInterval(() => void refresh(), everyMs) : null;
  timer?.unref();
  const view = {
    get mode() {
      return current.mode;
    },
    available: () => current.available(),
    app: (p: never) => current.app(p),
    context: (p: never, m: unknown) => current.context(p, m),
    refresh,
    stop: () => {
      if (timer) clearInterval(timer);
    },
  };
  return view as unknown as T & { refresh(): Promise<void>; stop(): void };
}

/**
 * Starts the registry without waiting on the database: if the console values cannot be read at boot (database
 * still starting), it runs on the server settings alone and retries every `retryMs` until it has them, then falls
 * back to the normal refresh. A service never fails to start because credentials were briefly unreadable.
 */
export async function bootApps<T extends AppsLike<unknown, unknown, unknown>>(
  rebuild: () => Promise<T>,
  fallback: () => T,
  opts: { everyMs: number; retryMs?: number; onError: (err: unknown) => void },
): Promise<T & { refresh(): Promise<void>; stop(): void }> {
  let first: T;
  let loaded = true;
  try {
    first = await rebuild();
  } catch (err) {
    opts.onError(err);
    first = fallback();
    loaded = false;
  }
  const apps = refreshingApps(first, rebuild, opts.everyMs, opts.onError);
  if (!loaded) {
    const retry = setInterval(() => {
      void rebuild().then(
        async () => {
          clearInterval(retry);
          await apps.refresh();
        },
        () => undefined,
      );
    }, opts.retryMs ?? 15_000);
    retry.unref();
    const stop = apps.stop;
    apps.stop = () => {
      clearInterval(retry);
      stop();
    };
  }
  return apps;
}
