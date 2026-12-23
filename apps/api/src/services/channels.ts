/**
 * Channels: connect (OAuth 2.0 with PKCE, or manual for Telegram), choose accounts, disconnect, health and
 * posting rules. Tokens never leave the server: they are sealed with the tenant data key (vault) and, while an
 * account choice is pending, held in Redis sealed with the master key for at most 10 minutes.
 */
import { createHash } from 'node:crypto';
import { AppError } from '@md/core';
import {
  connector,
  isConnectorError,
  LIMITS,
  PLATFORMS,
  type ConnectedAccount,
  type PlatformId,
} from '@md/connectors';
import { withTenant } from '@md/db';
import { emit, loadChannelAuth, storeChannelAuth } from '@md/publishing';
import type { AppContext } from '../context.js';
import { randomToken } from '../lib/crypto.js';
import { audit } from './audit.js';

export interface Actor {
  userId: string;
  tenantId: string;
  workspaceId: string;
  meta: { ip?: string | undefined; userAgent?: string | undefined; requestId?: string | undefined };
}

const STATE_TTL = 600;
const stateKey = (s: string) => `md:oauth:${s}`;
const pickKey = (s: string) => `md:oauth-pick:${s}`;

interface OAuthState {
  tenantId: string;
  workspaceId: string;
  userId: string;
  platform: PlatformId;
  verifier: string;
}

const noMedia = { async *chunks() {} };

export function platformCatalogue(ctx: AppContext) {
  const available = new Set(ctx.apps.available());
  return PLATFORMS.map((p) => {
    const c = connector(p);
    const L = LIMITS[p];
    return {
      platform: p,
      name: c.displayName,
      connectFlow: c.connectFlow,
      configured: available.has(p),
      capabilities: c.capabilities,
      limits: L,
    };
  });
}

/** Step 1: returns the platform's consent URL (in sandbox mode, our own callback with a sandbox code). */
export async function startConnect(
  ctx: AppContext,
  a: Actor,
  platform: PlatformId,
): Promise<{ url: string }> {
  const c = connector(platform);
  if (c.connectFlow !== 'oauth')
    throw new AppError('validation_failed', 'manual connect', { platform: 'manual' });
  const app = ctx.apps.app(platform);
  if (!app) throw new AppError('provider_unavailable', `${platform} is not configured`);
  const state = randomToken(24);
  const verifier = randomToken(48);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const st: OAuthState = {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    userId: a.userId,
    platform,
    verifier,
  };
  await ctx.redis.set(stateKey(state), JSON.stringify(st), 'EX', STATE_TTL);
  if (ctx.apps.mode === 'sandbox') {
    return { url: `${app.redirectUri}?code=sandbox-code&state=${encodeURIComponent(state)}` };
  }
  return { url: c.authorizeUrl(state, challenge, app) };
}

/**
 * Step 2 (browser redirect from the platform): exchanges the code, then either saves the only account or keeps
 * the choices for the user to pick. Returns where to send the browser.
 */
export async function finishConnect(
  ctx: AppContext,
  q: { code?: string; state?: string; error?: string },
  userId: string,
): Promise<string> {
  const base = new URL('/channels/add-channel', ctx.config.PUBLIC_WEB_URL);
  const raw = q.state ? await ctx.redis.getdel(stateKey(q.state)) : null;
  if (!raw) {
    base.searchParams.set('error', 'expired');
    return base.toString();
  }
  const st = JSON.parse(raw) as OAuthState;
  if (st.userId !== userId) {
    base.searchParams.set('error', 'expired');
    return base.toString();
  }
  if (q.error || !q.code) {
    base.searchParams.set('error', 'denied');
    return base.toString();
  }
  let accounts: ConnectedAccount[];
  try {
    accounts = await connector(st.platform).exchangeCode(
      q.code,
      st.verifier,
      ctx.apps.context(st.platform, noMedia),
    );
  } catch (e) {
    ctx.log.warn(
      { platform: st.platform, err: isConnectorError(e) ? e.toJSON() : String(e) },
      'channel connect failed',
    );
    base.searchParams.set('error', 'exchange');
    return base.toString();
  }
  if (!accounts.length) {
    base.searchParams.set('error', 'no_accounts');
    return base.toString();
  }
  const pick = randomToken(16);
  const sealed = Buffer.from(
    ctx.keys.sealPlatform(JSON.stringify({ st, accounts }), `oauth-pick:${pick}`),
  ).toString('base64');
  await ctx.redis.set(pickKey(pick), sealed, 'EX', STATE_TTL);
  base.searchParams.set('pick', pick);
  base.searchParams.set('platform', st.platform);
  return base.toString();
}

function readPick(ctx: AppContext, pick: string, sealed: string | null) {
  if (!sealed) throw new AppError('not_found', 'pick expired');
  return JSON.parse(ctx.keys.openPlatform(Buffer.from(sealed, 'base64'), `oauth-pick:${pick}`)) as {
    st: OAuthState;
    accounts: ConnectedAccount[];
  };
}

/** Lists the accounts waiting to be chosen (names only, never tokens). */
export async function pendingPick(ctx: AppContext, a: Actor, pick: string) {
  const { st, accounts } = readPick(ctx, pick, await ctx.redis.get(pickKey(pick)));
  if (st.userId !== a.userId || st.tenantId !== a.tenantId) throw new AppError('not_found', 'pick');
  return {
    platform: st.platform,
    workspaceId: st.workspaceId,
    accounts: accounts.map((x, i) => ({
      index: i,
      name: x.name,
      handle: x.handle ?? null,
      avatarUrl: x.avatarUrl ?? null,
    })),
  };
}

export async function completePick(ctx: AppContext, a: Actor, pick: string, indexes: number[]) {
  const { st, accounts } = readPick(ctx, pick, await ctx.redis.getdel(pickKey(pick)));
  if (st.userId !== a.userId || st.tenantId !== a.tenantId) throw new AppError('not_found', 'pick');
  const chosen = [...new Set(indexes)].map((i) => accounts[i]).filter((x): x is ConnectedAccount => !!x);
  if (!chosen.length) throw new AppError('validation_failed', 'no account chosen', { indexes: 'required' });
  return saveAccounts(ctx, { ...a, workspaceId: st.workspaceId }, st.platform, chosen);
}

export async function connectManual(
  ctx: AppContext,
  a: Actor,
  platform: PlatformId,
  input: Record<string, string>,
) {
  const c = connector(platform);
  if (c.connectFlow !== 'manual' || !c.connectManual)
    throw new AppError('validation_failed', 'oauth platform', { platform: 'oauth' });
  if (!ctx.apps.app(platform)) throw new AppError('provider_unavailable', `${platform} is not configured`);
  try {
    const accounts = await c.connectManual(input, ctx.apps.context(platform, noMedia));
    return await saveAccounts(ctx, a, platform, accounts);
  } catch (e) {
    if (isConnectorError(e)) {
      throw new AppError('validation_failed', e.message, {
        chat: e.kind === 'permission' ? 'bot_not_admin' : 'invalid',
      });
    }
    throw e;
  }
}

async function saveAccounts(ctx: AppContext, a: Actor, platform: PlatformId, accounts: ConnectedAccount[]) {
  const now = ctx.now();
  const ids = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const out: string[] = [];
    for (const acc of accounts) {
      const data = {
        name: acc.name.slice(0, 200),
        handle: acc.handle?.slice(0, 120) ?? null,
        avatarUrl: acc.avatarUrl ?? null,
        health: 'connected' as const,
        healthDetail: null,
        scopes: acc.auth.scopes ?? [],
        tokenExpiresAt: acc.auth.expiresAt ? new Date(acc.auth.expiresAt) : null,
        lastHealthAt: now,
        deletedAt: null,
      };
      const ch = await tx.channel.upsert({
        where: {
          workspaceId_platform_externalAccountId: {
            workspaceId: a.workspaceId,
            platform,
            externalAccountId: acc.auth.externalAccountId,
          },
        },
        update: data,
        create: {
          tenantId: a.tenantId,
          workspaceId: a.workspaceId,
          platform,
          externalAccountId: acc.auth.externalAccountId,
          createdBy: a.userId,
          ...data,
        },
      });
      await storeChannelAuth(tx, ctx.keys, a.tenantId, ch.id, acc.auth);
      out.push(ch.id);
    }
    return out;
  });
  for (const id of ids) {
    await audit(ctx.sysDb, ctx.log, {
      tenantId: a.tenantId,
      workspaceId: a.workspaceId,
      actorId: a.userId,
      actorType: 'user',
      action: 'channel.connected',
      entityType: 'channel',
      entityId: id,
      data: { platform },
      ...a.meta,
    });
    await emit(ctx.redis, a.tenantId, {
      type: 'channel.updated',
      workspaceId: a.workspaceId,
      id,
      status: 'connected',
    });
  }
  return { channelIds: ids };
}

export async function listChannels(ctx: AppContext, a: Actor) {
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.channel.findMany({
      where: { workspaceId: a.workspaceId, deletedAt: null },
      orderBy: [{ platform: 'asc' }, { name: 'asc' }],
    }),
  );
  const now = ctx.now().getTime();
  return rows.map((c) => ({
    id: c.id,
    platform: c.platform,
    name: c.name,
    handle: c.handle,
    avatarUrl: c.avatarUrl,
    health: c.health,
    healthDetail: c.healthDetail,
    tokenExpiresAt: c.tokenExpiresAt,
    expiresInDays: c.tokenExpiresAt ? Math.floor((c.tokenExpiresAt.getTime() - now) / 86_400_000) : null,
    lastHealthAt: c.lastHealthAt,
    postingRules: c.postingRules as Record<string, unknown>,
    createdAt: c.createdAt,
  }));
}

export async function disconnect(ctx: AppContext, a: Actor, id: string) {
  const cancelled = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const ch = await tx.channel.findFirst({ where: { id, workspaceId: a.workspaceId, deletedAt: null } });
    if (!ch) throw new AppError('not_found', 'channel');
    await tx.channelToken.deleteMany({ where: { channelId: id } });
    await tx.channel.update({
      where: { id },
      data: { deletedAt: ctx.now(), health: 'reconnect_needed', healthDetail: 'Disconnected' },
    });
    const r = await tx.publishJob.updateMany({
      where: { status: { in: ['pending', 'failed_retryable', 'held'] }, postVersion: { channelId: id } },
      data: { status: 'cancelled' },
    });
    await tx.postVersion.updateMany({
      where: { channelId: id, status: { in: ['queued', 'publishing'] } },
      data: { status: 'failed', lastError: { kind: 'permission', message: 'Channel disconnected' } },
    });
    return r.count;
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'channel.disconnected',
    entityType: 'channel',
    entityId: id,
    data: { cancelledJobs: cancelled },
    ...a.meta,
  });
  return { cancelledJobs: cancelled };
}

export async function checkHealth(ctx: AppContext, a: Actor, id: string) {
  const { ch, auth } = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const c = await tx.channel.findFirst({ where: { id, workspaceId: a.workspaceId, deletedAt: null } });
    if (!c) throw new AppError('not_found', 'channel');
    return { ch: c, auth: await loadChannelAuth(tx, ctx.keys, a.tenantId, id).catch(() => null) };
  });
  const p = ch.platform as PlatformId;
  const h = !auth
    ? { health: 'reconnect_needed' as const, detail: 'No stored token' }
    : !ctx.apps.app(p)
      ? { health: ch.health, detail: ch.healthDetail ?? undefined }
      : await connector(p)
          .health(auth, ctx.apps.context(p, noMedia))
          .catch((e: Error) => ({ health: 'platform_outage' as const, detail: e.message.slice(0, 300) }));
  await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.channel.update({
      where: { id },
      data: { health: h.health, healthDetail: h.detail ?? null, lastHealthAt: ctx.now() },
    }),
  );
  await emit(ctx.redis, a.tenantId, {
    type: 'channel.updated',
    workspaceId: a.workspaceId,
    id,
    status: h.health,
  });
  return { health: h.health, detail: h.detail ?? null };
}

export async function listTargets(ctx: AppContext, a: Actor, id: string) {
  const { ch, auth } = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const c = await tx.channel.findFirst({ where: { id, workspaceId: a.workspaceId, deletedAt: null } });
    if (!c) throw new AppError('not_found', 'channel');
    return { ch: c, auth: await loadChannelAuth(tx, ctx.keys, a.tenantId, id) };
  });
  const c = connector(ch.platform as PlatformId);
  if (!c.listTargets) return [];
  return c.listTargets(auth, ctx.apps.context(ch.platform as PlatformId, noMedia));
}

export interface PostingRules {
  signature?: string;
  defaultHashtags?: string[];
  boardId?: string;
  language?: 'en' | 'fr';
}

export async function setPostingRules(ctx: AppContext, a: Actor, id: string, rules: PostingRules) {
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const c = await tx.channel.findFirst({ where: { id, workspaceId: a.workspaceId, deletedAt: null } });
    if (!c) throw new AppError('not_found', 'channel');
    await tx.channel.update({ where: { id }, data: { postingRules: rules as object } });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'channel.rules_updated',
    entityType: 'channel',
    entityId: id,
    ...a.meta,
  });
}
