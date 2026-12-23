/**
 * Platform developer-app credentials and the connector context. Credentials come from the environment
 * (Docker secrets in production). In sandbox mode every platform is answered in-process by the sandbox.
 */
import type { ConnectorContext, MediaReader, PlatformApp, PlatformId } from '@md/connectors';
import { sandboxFetch } from '@md/connectors/testing';

const ENV: Record<PlatformId, [id: string, secret: string]> = {
  facebook: ['META_APP_ID', 'META_APP_SECRET'],
  instagram: ['META_APP_ID', 'META_APP_SECRET'],
  whatsapp: ['META_APP_ID', 'META_APP_SECRET'],
  threads: ['THREADS_APP_ID', 'THREADS_APP_SECRET'],
  x: ['X_CLIENT_ID', 'X_CLIENT_SECRET'],
  linkedin: ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET'],
  tiktok: ['TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET'],
  youtube: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  google_business: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  pinterest: ['PINTEREST_APP_ID', 'PINTEREST_APP_SECRET'],
  telegram: ['TELEGRAM_BOT_USERNAME', 'TELEGRAM_BOT_TOKEN'],
};

export type ConnectorsMode = 'live' | 'sandbox';

export interface PlatformApps {
  mode: ConnectorsMode;
  /** Platforms with credentials configured (all of them in sandbox mode). */
  available(): PlatformId[];
  app(p: PlatformId): PlatformApp | undefined;
  context(p: PlatformId, media: MediaReader): ConnectorContext;
}

export function platformApps(
  env: NodeJS.ProcessEnv,
  mode: ConnectorsMode,
  publicApiUrl: string,
): PlatformApps {
  if (mode === 'sandbox' && env.NODE_ENV === 'production') {
    throw new Error('CONNECTORS_MODE=sandbox is not allowed in production');
  }
  const redirectUri = new URL('/api/channels/callback', publicApiUrl).toString();
  const app = (p: PlatformId): PlatformApp | undefined => {
    if (mode === 'sandbox')
      return { clientId: `sandbox-${p}`, clientSecret: `sandbox-secret-${p}`, redirectUri };
    const [i, s] = ENV[p];
    const clientId = env[i];
    const clientSecret = env[s];
    return clientId && clientSecret ? { clientId, clientSecret, redirectUri } : undefined;
  };
  return {
    mode,
    available: () => (Object.keys(ENV) as PlatformId[]).filter((p) => app(p)),
    app,
    context(p, media) {
      const a = app(p);
      if (!a) throw new Error(`${p} is not configured (set ${ENV[p].join(' and ')})`);
      return { fetch: mode === 'sandbox' ? sandboxFetch : fetch, app: a, media };
    },
  };
}
