import { assertPublishable, defaultAdapt, validateWith } from '../base.js';
import { ConnectorError, type ErrorKind } from '../errors.js';
import { call, readAll } from '../http.js';
import type {
  AdaptedPost,
  ChannelAuth,
  Connector,
  ConnectorContext,
  HealthResult,
  MediaItem,
} from '../types.js';

const P = 'telegram' as const;
const MB = 1024 * 1024;
/** Bot API: by URL Telegram fetches photos up to 5 MB and other files up to 20 MB; uploads go to 10 MB / 50 MB. */
const URL_MAX = { image: 5 * MB, video: 20 * MB, document: 20 * MB };

interface TgReply<T> {
  ok: boolean;
  result?: T;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number; migrate_to_chat_id?: number };
}

function classify(status: number, body: unknown): { kind: ErrorKind; code?: number } | undefined {
  const b = body as TgReply<unknown>;
  const d = (b?.description ?? '').toLowerCase();
  if (status === 401) return { kind: 'auth', code: 401 };
  if (
    status === 403 ||
    d.includes('not enough rights') ||
    d.includes('bot is not a member') ||
    d.includes('kicked')
  )
    return { kind: 'permission', code: status };
  if (status === 429) return { kind: 'rate_limit', code: 429 };
  if (d.includes('chat not found')) return { kind: 'permission', code: status };
  return undefined;
}

/** The bot token is DigiSol's platform bot (app.clientSecret); tenants add the bot as a channel admin. */
async function tg<T>(
  ctx: ConnectorContext,
  method: string,
  payload: Record<string, unknown> | FormData,
): Promise<T> {
  const url = `https://api.telegram.org/bot${ctx.app.clientSecret}/${method}`;
  try {
    const r = await call<TgReply<T>>(
      P,
      ctx,
      url,
      payload instanceof FormData ? { method: 'POST', body: payload, classify } : { json: payload, classify },
    );
    return r.data.result as T;
  } catch (e) {
    // Never let the bot token appear in an error message.
    if (e instanceof ConnectorError) {
      const retry = /retry after (\d+)/i.exec(e.message)?.[1];
      throw new ConnectorError(P, e.kind, e.message.replaceAll(ctx.app.clientSecret, '***'), {
        httpStatus: e.httpStatus,
        platformCode: e.platformCode,
        ambiguous: e.ambiguous,
        retryAfterMs: e.retryAfterMs ?? (retry ? Number(retry) * 1000 : undefined),
      });
    }
    throw e;
  }
}

const byUrl = (m: MediaItem) => m.bytes <= URL_MAX[m.kind];
const tgType = (m: MediaItem) => (m.kind === 'image' ? 'photo' : m.kind);

interface Message {
  message_id: number;
  chat: { id: number; username?: string };
}

function link(auth: ChannelAuth, id: number) {
  const u = auth.extra?.username;
  return u ? `https://t.me/${u}/${id}` : undefined;
}

export const telegram: Connector = {
  id: P,
  displayName: 'Telegram channel or group',
  connectFlow: 'manual',
  requiredScopes: [],
  capabilities: {
    formats: ['text', 'image', 'video', 'carousel'],
    maxMedia: 10,
    altText: false,
    firstComment: false,
    auditGated: false,
    idempotentLookup: false,
  },

  authorizeUrl() {
    throw new ConnectorError(
      P,
      'validation',
      'Telegram connects by adding the DigiSol bot as an admin, not by OAuth',
    );
  },
  exchangeCode() {
    return Promise.reject(new ConnectorError(P, 'validation', 'use connectManual for Telegram'));
  },

  /** `input.chat` is @channelname or a numeric chat id. The bot must already be an admin that can post. */
  async connectManual(input, ctx) {
    const chat = (input.chat ?? '').trim();
    if (!/^(@[A-Za-z0-9_]{5,32}|-?\d{5,20})$/.test(chat)) {
      throw new ConnectorError(P, 'validation', 'enter the channel as @name or its numeric id');
    }
    const c = await tg<{ id: number; title?: string; username?: string; type: string }>(ctx, 'getChat', {
      chat_id: chat,
    });
    const h = await checkAdmin(ctx, String(c.id));
    if (h.health !== 'connected')
      throw new ConnectorError(P, 'permission', h.detail ?? 'bot cannot post here');
    return [
      {
        name: c.title ?? c.username ?? String(c.id),
        handle: c.username ? `@${c.username}` : undefined,
        auth: {
          accessToken: 'platform-bot',
          externalAccountId: String(c.id),
          extra: { ...(c.username ? { username: c.username } : {}), type: c.type },
        },
      },
    ];
  },

  adapt: (master, options) => defaultAdapt(P, master, options),
  validate: (post: AdaptedPost) => validateWith(post),

  async publish(post, auth, ctx) {
    assertPublishable(post, validateWith(post));
    const chat_id = auth.externalAccountId;
    const media = post.media;
    let msg: Message;
    if (!media.length) {
      msg = await tg<Message>(ctx, 'sendMessage', { chat_id, text: post.body });
    } else if (media.length === 1) {
      const m = media[0]!;
      const method = m.kind === 'image' ? 'sendPhoto' : m.kind === 'video' ? 'sendVideo' : 'sendDocument';
      const field = tgType(m);
      if (byUrl(m)) {
        msg = await tg<Message>(ctx, method, { chat_id, [field]: m.url, caption: post.body });
      } else {
        const fd = new FormData();
        fd.set('chat_id', chat_id);
        fd.set('caption', post.body);
        fd.set(
          field,
          new Blob([(await readAll(ctx, m)) as Uint8Array<ArrayBuffer>], { type: m.mime }),
          `${m.id}`,
        );
        msg = await tg<Message>(ctx, method, fd);
      }
    } else {
      const fd = new FormData();
      fd.set('chat_id', chat_id);
      const items: Record<string, unknown>[] = [];
      for (const [i, m] of media.entries()) {
        let ref = m.url;
        if (!byUrl(m)) {
          fd.set(
            `f${i}`,
            new Blob([(await readAll(ctx, m)) as Uint8Array<ArrayBuffer>], { type: m.mime }),
            `${m.id}`,
          );
          ref = `attach://f${i}`;
        }
        items.push({ type: tgType(m), media: ref, ...(i === 0 ? { caption: post.body } : {}) });
      }
      fd.set('media', JSON.stringify(items));
      const msgs = await tg<Message[]>(ctx, 'sendMediaGroup', fd);
      msg = msgs[0]!;
    }
    const url = link(auth, msg.message_id);
    return { status: 'published', externalId: `${msg.chat.id}:${msg.message_id}`, ...(url ? { url } : {}) };
  },

  health: (auth, ctx) => checkAdmin(ctx, auth.externalAccountId),
};

async function checkAdmin(ctx: ConnectorContext, chatId: string): Promise<HealthResult> {
  try {
    const me = await tg<{ id: number }>(ctx, 'getMe', {});
    const m = await tg<{ status: string; can_post_messages?: boolean }>(ctx, 'getChatMember', {
      chat_id: chatId,
      user_id: me.id,
    });
    if (m.status === 'creator' || (m.status === 'administrator' && m.can_post_messages !== false))
      return { health: 'connected' };
    return { health: 'permission_missing', detail: 'Make the DigiSol bot an admin with permission to post.' };
  } catch (e) {
    if (e instanceof ConnectorError && e.channelHealth) return { health: e.channelHealth, detail: e.message };
    throw e;
  }
}
