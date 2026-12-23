import type { Db } from '@md/db';
import type { ContentCredentials, Scanner, Storage } from '@md/media';
import type { Redis } from 'ioredis';
import type { FrameRenderer } from './browser.js';

export interface Log {
  info(o: object, msg?: string): void;
  warn(o: object, msg?: string): void;
  error(o: object, msg?: string): void;
}

export interface TtsConfig {
  /** Piper/Kokoro HTTP service: POST {text, voice, lang} -> audio/wav. Unset = only the sandbox voice. */
  url?: string;
  /** sandbox voice (FFmpeg flite, English only) for development and tests */
  sandbox: boolean;
}

export interface StudioDeps {
  /** md_app role, every query through withTenant() and RLS */
  db: Db;
  storage: Storage;
  scanner: Scanner;
  redis?: Pick<Redis, 'publish'>;
  log: Log;
  /** content credentials for AI media; null = AI generation refuses to run (fail closed) */
  credentials: ContentCredentials | null;
  renderer: () => Promise<FrameRenderer>;
  usdToXaf: number;
  tts: TtsConfig;
  now?: () => Date;
}
