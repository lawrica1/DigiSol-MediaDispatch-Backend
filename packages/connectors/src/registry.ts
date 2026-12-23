import { facebook } from './platforms/facebook.js';
import { googleBusiness } from './platforms/google-business.js';
import { instagram } from './platforms/instagram.js';
import { linkedin } from './platforms/linkedin.js';
import { pinterest } from './platforms/pinterest.js';
import { telegram } from './platforms/telegram.js';
import { threads } from './platforms/threads.js';
import { tiktok } from './platforms/tiktok.js';
import { whatsapp } from './platforms/whatsapp.js';
import { xConnector } from './platforms/x.js';
import { youtube } from './platforms/youtube.js';
import { PLATFORMS, type Connector, type PlatformId } from './types.js';

/** One line per platform: adding a connector touches only its own file and this map. */
export const CONNECTORS: Readonly<Record<PlatformId, Connector>> = {
  facebook,
  instagram,
  whatsapp,
  x: xConnector,
  tiktok,
  linkedin,
  youtube,
  threads,
  pinterest,
  telegram,
  google_business: googleBusiness,
};

export function connector(p: PlatformId): Connector {
  return CONNECTORS[p];
}

export function isPlatform(v: unknown): v is PlatformId {
  return typeof v === 'string' && (PLATFORMS as readonly string[]).includes(v);
}
