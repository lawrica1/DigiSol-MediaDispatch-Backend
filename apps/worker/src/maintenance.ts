/**
 * Periodic jobs. These are the only places the worker uses md_system (BYPASSRLS), to find work across tenants;
 * each row found is then handled inside withTenant(). Registered in docs/security/SYSTEM-ROLE-USES.md.
 */
import { connector, isConnectorError, type PlatformId } from '@md/connectors';
import type { KeyRing } from '@md/core/crypto';
import { withTenant, type Db } from '@md/db';
import { emit, loadChannelAuth, storeChannelAuth, type PlatformApps, type Queues } from '@md/publishing';
import type { MediaReader } from '@md/connectors';
import type { Redis } from 'ioredis';

export interface MaintenanceDeps {
  db: Db;
  sysDb: Db;
  keys: KeyRing;
  apps: PlatformApps;
  media: MediaReader;
  queues: Pick<Queues, 'publish'>;
  redis?: Pick<Redis, 'publish'>;
  now?: () => Date;
  log: { info(o: object, m: string): void; warn(o: object, m: string): void };
}

const DAY = 86_400_000;

/** Re-triggers jobs whose Redis trigger was lost, and releases jobs left "running" by a crashed worker. */
export async function reconcile(d: MaintenanceDeps): Promise<{ released: number; retriggered: number }> {
  const now = d.now?.() ?? new Date();
  const released = await d.sysDb.$queryRaw<{ id: string; tenant_id: string }[]>`
    UPDATE publish_jobs
       SET status = 'failed_retryable',
           next_run_at = now(),
           locked_at = NULL,
           last_error = jsonb_build_object('kind', 'internal', 'message', 'worker stopped during the attempt', 'ambiguous', true, 'retryable', true)
     WHERE status = 'running' AND locked_at < now() - interval '15 minutes'
     RETURNING id, tenant_id`;
  const due = await d.sysDb.$queryRaw<{ id: string; tenant_id: string }[]>`
    SELECT id, tenant_id FROM publish_jobs
     WHERE status IN ('pending', 'failed_retryable') AND next_run_at <= now() - interval '2 minutes'
     ORDER BY next_run_at LIMIT 500`;
  const all = [...released, ...due];
  for (const j of all) {
    // A distinct trigger id per reconcile pass: a kept "completed" trigger must not block the re-run.
    await d.queues.publish.add(
      'publish',
      { tenantId: j.tenant_id, publishJobId: j.id },
      { jobId: `${j.id}-r${now.getTime()}` },
    );
  }
  if (all.length)
    d.log.warn({ released: released.length, retriggered: due.length }, 'reconciled publish jobs');
  return { released: released.length, retriggered: due.length };
}

interface ChannelRow {
  id: string;
  tenant_id: string;
  workspace_id: string;
  platform: PlatformId;
  token_expires_at: Date | null;
}

/** Refreshes tokens that expire within 7 days; marks the rest expiring (7 days, 1 day) or reconnect-needed. */
export async function refreshTokens(d: MaintenanceDeps): Promise<{ refreshed: number; flagged: number }> {
  const now = d.now?.() ?? new Date();
  const rows = await d.sysDb.$queryRaw<ChannelRow[]>`
    SELECT id, tenant_id, workspace_id, platform::text AS platform, token_expires_at FROM channels
     WHERE deleted_at IS NULL AND token_expires_at IS NOT NULL AND token_expires_at < now() + interval '7 days'
     LIMIT 1000`;
  let refreshed = 0;
  let flagged = 0;
  for (const ch of rows) {
    const c = connector(ch.platform);
    if (!d.apps.app(ch.platform)) continue;
    try {
      if (!c.refresh) throw new Error('no refresh');
      const auth = await withTenant(d.db, ch.tenant_id, (tx) =>
        loadChannelAuth(tx, d.keys, ch.tenant_id, ch.id),
      );
      const next = await c.refresh(auth, d.apps.context(ch.platform, d.media));
      await withTenant(d.db, ch.tenant_id, async (tx) => {
        await storeChannelAuth(tx, d.keys, ch.tenant_id, ch.id, next);
        await tx.channel.update({
          where: { id: ch.id },
          data: {
            tokenExpiresAt: next.expiresAt ? new Date(next.expiresAt) : null,
            health: 'connected',
            healthDetail: null,
            lastHealthAt: now,
          },
        });
      });
      refreshed++;
    } catch (e) {
      const expired = !ch.token_expires_at || ch.token_expires_at.getTime() <= now.getTime();
      const health = expired || (isConnectorError(e) && e.kind === 'auth') ? 'reconnect_needed' : 'expiring';
      const days = ch.token_expires_at
        ? Math.max(0, Math.ceil((ch.token_expires_at.getTime() - now.getTime()) / DAY))
        : 0;
      await withTenant(d.db, ch.tenant_id, (tx) =>
        tx.channel.update({
          where: { id: ch.id },
          data: {
            health,
            healthDetail:
              health === 'expiring'
                ? `Connection expires in ${days} day(s). Reconnect to renew it.`
                : 'Connection expired. Reconnect it.',
            lastHealthAt: now,
          },
        }),
      );
      await emit(d.redis, ch.tenant_id, {
        type: 'channel.updated',
        workspaceId: ch.workspace_id,
        id: ch.id,
        status: health,
      });
      flagged++;
    }
  }
  return { refreshed, flagged };
}

/**
 * Asks each platform whether the connection still works (token valid, permission present, bot still admin). Sample
 * channels (demo data without a connection) are left alone.
 */
export async function healthChecks(d: MaintenanceDeps): Promise<number> {
  const now = d.now?.() ?? new Date();
  const rows = await d.sysDb.$queryRaw<ChannelRow[]>`
    SELECT id, tenant_id, workspace_id, platform::text AS platform, token_expires_at FROM channels
     WHERE deleted_at IS NULL AND (last_health_at IS NULL OR last_health_at < now() - interval '6 hours')
       AND coalesce((capabilities->>'sample')::boolean, false) = false
     ORDER BY last_health_at NULLS FIRST LIMIT 500`;
  let n = 0;
  for (const ch of rows) {
    if (!d.apps.app(ch.platform)) continue;
    const auth = await withTenant(d.db, ch.tenant_id, (tx) =>
      loadChannelAuth(tx, d.keys, ch.tenant_id, ch.id),
    ).catch(() => null);
    const h = auth
      ? await connector(ch.platform)
          .health(auth, d.apps.context(ch.platform, d.media))
          .catch((e: Error) => ({ health: 'platform_outage' as const, detail: e.message.slice(0, 300) }))
      : { health: 'reconnect_needed' as const, detail: 'No stored token' };
    await withTenant(d.db, ch.tenant_id, (tx) =>
      tx.channel.update({
        where: { id: ch.id },
        data: { health: h.health, healthDetail: h.detail ?? null, lastHealthAt: now },
      }),
    );
    await emit(d.redis, ch.tenant_id, {
      type: 'channel.updated',
      workspaceId: ch.workspace_id,
      id: ch.id,
      status: h.health,
    });
    n++;
  }
  return n;
}

/**
 * Empties the Media Library trash: files deleted more than `days` ago are removed from storage (file, thumbnail and
 * any leftover quarantine copy), then the row is deleted under withTenant(). Also clears refused uploads (infected or
 * failed) after a day. Runs daily.
 */
export async function purgeTrash(
  d: Pick<MaintenanceDeps, 'db' | 'sysDb' | 'log' | 'now'> & {
    storage: { delete(key: string): Promise<void> };
  },
  days = 30,
): Promise<{ purged: number }> {
  const now = d.now?.() ?? new Date();
  const trashBefore = new Date(now.getTime() - days * DAY);
  const refusedBefore = new Date(now.getTime() - DAY);
  const rows = await d.sysDb.$queryRaw<
    {
      id: string;
      tenant_id: string;
      storage_key: string;
      thumb_key: string | null;
      quarantine_key: string | null;
    }[]
  >`
    SELECT id, tenant_id, storage_key, thumb_key, quarantine_key FROM media_assets
     WHERE (deleted_at IS NOT NULL AND deleted_at < ${trashBefore})
        OR (scan_status IN ('infected', 'failed') AND created_at < ${refusedBefore})
     ORDER BY created_at LIMIT 500`;
  let purged = 0;
  for (const r of rows) {
    for (const k of [r.storage_key, r.thumb_key, r.quarantine_key])
      if (k) await d.storage.delete(k).catch(() => undefined);
    await withTenant(d.db, r.tenant_id, (tx) => tx.mediaAsset.delete({ where: { id: r.id } }));
    purged++;
  }
  if (purged) d.log.info({ purged }, 'emptied media trash');
  return { purged };
}
