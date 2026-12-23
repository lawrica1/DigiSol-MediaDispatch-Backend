/**
 * Connector SDK contract (SDD). Every platform is one module implementing `Connector`; adding a
 * platform means one new file in `platforms/` plus one line in `registry.ts`.
 *
 * Connectors never import a platform SDK: they speak HTTPS through `ctx.fetch`, so production uses Node's fetch
 * and tests replay documented fixtures through the same code path.
 */

export const PLATFORMS = [
  'facebook',
  'instagram',
  'whatsapp',
  'x',
  'tiktok',
  'linkedin',
  'youtube',
  'threads',
  'pinterest',
  'telegram',
  'google_business',
] as const;
export type PlatformId = (typeof PLATFORMS)[number];

export type PostFormat =
  | 'text'
  | 'link'
  | 'image'
  | 'carousel'
  | 'video'
  | 'reel'
  | 'template'
  | 'handoff'
  | 'pin'
  | 'update'
  | 'event'
  | 'offer';

export type ChannelHealth =
  'connected' | 'expiring' | 'reconnect_needed' | 'permission_missing' | 'rate_limited' | 'platform_outage';

export interface MediaItem {
  id: string;
  kind: 'image' | 'video' | 'document';
  mime: string;
  bytes: number;
  width?: number;
  height?: number;
  durationMs?: number;
  fps?: number;
  /** Signed, time-limited HTTPS URL the platform can fetch (R2 presigned GET). */
  url: string;
  altText?: string;
  /** Creative Studio placeholder photos are never publishable (Brand Check rule). */
  isPlaceholder?: boolean;
}

/** The master post as written in Compose. */
export interface MasterInput {
  body: string;
  title?: string;
  link?: string;
  hashtags?: string[];
  media: MediaItem[];
}

/** One platform version of a master post, after `adapt` and the user's per-platform edits. */
export interface AdaptedPost {
  platform: PlatformId;
  format: PostFormat;
  body: string;
  title?: string;
  link?: string;
  media: MediaItem[];
  /** Platform-specific choices, e.g. TikTok privacy, YouTube madeForKids, Pinterest boardId, WhatsApp template. */
  options: Record<string, unknown>;
}

/** Decrypted channel credentials. Lives only in worker memory; at rest it is sealed with the tenant data key. */
export interface ChannelAuth {
  accessToken: string;
  refreshToken?: string;
  /** ISO time the access token expires, when the platform says. */
  expiresAt?: string;
  /** The account posted to: Page id, IG user id, chat id, organization URN, location name… */
  externalAccountId: string;
  scopes?: string[];
  extra?: Record<string, string>;
}

export interface ConnectedAccount {
  auth: ChannelAuth;
  name: string;
  handle?: string;
  avatarUrl?: string;
}

export interface PlatformApp {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface MediaReader {
  /** Streams the media bytes in chunks of `size` (last chunk may be shorter). */
  chunks(item: MediaItem, size: number): AsyncIterable<Uint8Array>;
}

export interface ConnectorContext {
  fetch: typeof fetch;
  app: PlatformApp;
  media: MediaReader;
  now?: () => Date;
}

/** Work a platform is still doing (video processing, container status); the worker calls `resume` later. */
export interface PendingRef {
  step: string;
  ref: string;
  data?: Record<string, string>;
}

export type PublishResult =
  | { status: 'published'; externalId: string; url?: string; detail?: Record<string, unknown> }
  | { status: 'processing'; pending: PendingRef; retryInMs: number }
  /** No API exists (WhatsApp Status/Channels): content is prepared and a person finishes in the app. */
  | { status: 'handoff'; instructions: 'whatsapp_status' | 'whatsapp_channel'; deepLink?: string };

export type Severity = 'blocker' | 'warning' | 'tip';

export interface FixAction {
  id:
    | 'truncate_body'
    | 'trim_hashtags'
    | 'trim_mentions'
    | 'drop_extra_media'
    | 'title_from_body'
    | 'remove_link'
    | 'switch_to_inbox';
}

export interface Issue {
  code: string;
  severity: Severity;
  field: string;
  /** Plain-language explanation in both product languages. */
  message: { en: string; fr: string };
  params?: Record<string, string | number>;
  fix?: FixAction;
  source?: string;
}

export interface Capabilities {
  formats: PostFormat[];
  maxMedia: number;
  altText: boolean;
  firstComment: boolean;
  /** Can the API publish publicly today, or only to an inbox/private until the app is audited? */
  auditGated: boolean;
  /** No reliable "already posted?" lookup: retries after an ambiguous timeout are held for manual review. */
  idempotentLookup: boolean;
}

export interface HealthResult {
  health: ChannelHealth;
  detail?: string;
  scopes?: string[];
}

export interface Target {
  id: string;
  name: string;
}

export interface Connector {
  readonly id: PlatformId;
  readonly displayName: string;
  readonly capabilities: Capabilities;
  readonly requiredScopes: readonly string[];
  /** `oauth`: redirect flow. `manual`: the user enters an identifier (Telegram channel) after adding our bot. */
  readonly connectFlow: 'oauth' | 'manual';
  authorizeUrl(state: string, codeChallenge: string, app: PlatformApp): string;
  exchangeCode(code: string, codeVerifier: string, ctx: ConnectorContext): Promise<ConnectedAccount[]>;
  connectManual?(input: Record<string, string>, ctx: ConnectorContext): Promise<ConnectedAccount[]>;
  /** Places a post can go inside an account (Pinterest boards). */
  listTargets?(auth: ChannelAuth, ctx: ConnectorContext): Promise<Target[]>;
  refresh?(auth: ChannelAuth, ctx: ConnectorContext): Promise<ChannelAuth>;
  adapt(master: MasterInput, options?: Record<string, unknown>): AdaptedPost;
  validate(post: AdaptedPost): Issue[];
  publish(post: AdaptedPost, auth: ChannelAuth, ctx: ConnectorContext): Promise<PublishResult>;
  resume?(
    pending: PendingRef,
    auth: ChannelAuth,
    ctx: ConnectorContext,
    post: AdaptedPost,
  ): Promise<PublishResult>;
  /** Looks for a post already created by an earlier attempt (timeout after success) so retries never duplicate. */
  findExisting?(
    post: AdaptedPost,
    auth: ChannelAuth,
    since: Date,
    ctx: ConnectorContext,
  ): Promise<{ externalId: string; url?: string } | null>;
  health(auth: ChannelAuth, ctx: ConnectorContext): Promise<HealthResult>;
}
