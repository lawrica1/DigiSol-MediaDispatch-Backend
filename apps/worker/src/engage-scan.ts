/**
 * 3.4 maintenance scans. Like maintenance.ts, these are the only places the 3.4 jobs use md_system (BYPASSRLS): each
 * query only finds which rows are due across tenants; the work itself runs in engage.ts inside withTenant() on md_app.
 * Registered in docs/security/SYSTEM-ROLE-USES.md.
 */
import { ENGAGE, type PlatformId } from '@md/connectors';
import type { Db } from '@md/db';
import type { EngagePayload, Queues } from '@md/publishing';
import type { Redis } from 'ioredis';
import {
  paceBoost,
  queueScheduledReport,
  remindApproval,
  runRecurring,
  sendDigest,
  slaBreach,
  type EngageDeps,
} from './engage.js';

export interface ScanDeps extends EngageDeps {
  sysDb: Db;
  engageQueue: Pick<Queues['engage'], 'add'>;
  /** SET NX for "tell once" keys (SLA alerts). */
  once?: Pick<Redis, 'set'> | undefined;
}

type Row = { id: string; tenant_id: string };
const slot = (now: Date, minutes: number) => Math.floor(now.getTime() / (minutes * 60_000));

/**
 * Every 15 minutes: asks each connected channel for new comments and messages; every 6 hours: for metrics. Channels
 * without a stored token (sample data, or not connected yet) are skipped. X inbox reads cost money per request, so X
 * is only read when someone switched its inbox sync on.
 */
export async function engageSync(d: ScanDeps): Promise<{ inbox: number; insights: number }> {
  const now = d.now?.() ?? new Date();
  const rows = await d.sysDb.$queryRaw<(Row & { platform: string; inbox_on: boolean })[]>`
    SELECT c.id, c.tenant_id, c.platform::text AS platform, coalesce((c.inbox_sync->>'enabled')::boolean, false) AS inbox_on
      FROM channels c JOIN channel_tokens t ON t.channel_id = c.id
     WHERE c.deleted_at IS NULL AND c.health NOT IN ('reconnect_needed', 'permission_missing')
     ORDER BY c.id LIMIT 2000`;
  const inboxSlot = slot(now, 15);
  const insightSlot = slot(now, 360);
  let inbox = 0;
  let insights = 0;
  for (const r of rows) {
    const a = ENGAGE[r.platform as PlatformId];
    if (a?.inbox && (r.platform !== 'x' || r.inbox_on)) {
      await d.engageQueue.add(
        'sync-inbox',
        { task: 'sync-inbox', tenantId: r.tenant_id, channelId: r.id } satisfies EngagePayload,
        { jobId: `inbox-${r.id}-${inboxSlot}` },
      );
      inbox++;
    }
    if (a?.insights) {
      await d.engageQueue.add(
        'sync-insights',
        { task: 'sync-insights', tenantId: r.tenant_id, channelId: r.id } satisfies EngagePayload,
        { jobId: `insights-${r.id}-${insightSlot}` },
      );
      insights++;
    }
  }
  return { inbox, insights };
}

/** Recurring posts due within 15 minutes (so the copy is queued before its time). */
export async function recurringPosts(d: ScanDeps): Promise<number> {
  const rows = await d.sysDb.$queryRaw<Row[]>`
    SELECT id, tenant_id FROM recurring_posts
     WHERE active AND next_run_at IS NOT NULL AND next_run_at <= now() + interval '15 minutes'
     ORDER BY next_run_at LIMIT 200`;
  let n = 0;
  for (const r of rows) {
    try {
      if ((await runRecurring(d, r.tenant_id, r.id)) !== 'skipped') n++;
    } catch (err) {
      d.log.error({ err, recurringId: r.id }, 'recurring post failed');
    }
  }
  return n;
}

/** Pending approvals past their due time, reminded at most once a day. */
export async function approvalReminders(d: ScanDeps): Promise<number> {
  const rows = await d.sysDb.$queryRaw<Row[]>`
    SELECT id, tenant_id FROM approvals
     WHERE status = 'pending' AND due_at < now() AND (reminded_at IS NULL OR reminded_at < now() - interval '1 day')
     ORDER BY due_at LIMIT 500`;
  let n = 0;
  for (const r of rows) n += (await remindApproval(d, r.tenant_id, r.id)) > 0 ? 1 : 0;
  return n;
}

/** Open conversations past their response time; each breach is announced once. */
export async function inboxSla(d: ScanDeps): Promise<number> {
  const rows = await d.sysDb.$queryRaw<(Row & { sla_due_at: Date })[]>`
    SELECT id, tenant_id, sla_due_at FROM inbox_threads
     WHERE status = 'open' AND sla_due_at < now() AND sla_due_at > now() - interval '3 days'
     ORDER BY sla_due_at LIMIT 500`;
  let n = 0;
  for (const r of rows) {
    const key = `md:sla:${r.id}:${r.sla_due_at.getTime()}`;
    if (d.once && (await d.once.set(key, '1', 'EX', 4 * 86_400, 'NX')) !== 'OK') continue;
    if ((await slaBreach(d, r.tenant_id, r.id)) > 0) n++;
  }
  return n;
}

/** Saved reports whose schedule is due: a run is queued and the next time is set. */
export async function scheduledReports(d: ScanDeps): Promise<number> {
  const rows = await d.sysDb.$queryRaw<Row[]>`
    SELECT id, tenant_id FROM reports
     WHERE deleted_at IS NULL AND schedule_cron IS NOT NULL AND next_run_at <= now()
     ORDER BY next_run_at LIMIT 200`;
  let n = 0;
  for (const r of rows) {
    const runId = await queueScheduledReport(d, r.tenant_id, r.id);
    if (!runId) continue;
    await d.engageQueue.add(
      'report',
      { task: 'report', tenantId: r.tenant_id, reportRunId: runId } satisfies EngagePayload,
      { jobId: `report-${runId}` },
    );
    n++;
  }
  return n;
}

/** Approved and running boosts (sandbox pacing; anything else is stopped with nothing spent). */
export async function boostPacer(d: ScanDeps): Promise<number> {
  const rows = await d.sysDb.$queryRaw<Row[]>`
    SELECT id, tenant_id FROM ad_boosts WHERE status IN ('approved', 'running') ORDER BY start_at LIMIT 500`;
  for (const r of rows) await paceBoost(d, r.tenant_id, r.id);
  return rows.length;
}

/** People with held emails (digest or quiet hours). */
export async function notificationDigest(d: ScanDeps): Promise<number> {
  const rows = await d.sysDb.$queryRaw<{ tenant_id: string; recipient: string }[]>`
    SELECT DISTINCT tenant_id, recipient FROM notification_deliveries
     WHERE channel = 'email' AND status = 'held' LIMIT 1000`;
  let n = 0;
  for (const r of rows) n += await sendDigest(d, r.tenant_id, r.recipient);
  return n;
}
