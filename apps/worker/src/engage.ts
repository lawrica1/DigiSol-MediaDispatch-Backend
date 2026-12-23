/**
 * Plan, engage, measure (3.4): the per-tenant work behind the md-engage queue and the 3.4 maintenance tasks. Every
 * function here runs inside withTenant() on md_app; the cross-tenant scans that find the work are in engage-scan.ts.
 *
 * - reply: sends one queued Unified Inbox reply (attempts 1: a failed reply waits for a person to retry it).
 * - sync-inbox / sync-insights: pulls comments, messages and metrics for one connected channel.
 * - report: builds a report file (PDF, Excel or zipped CSV), stores it and tells the people who asked for it.
 * - recurring posts, approval reminders, inbox SLA alerts, boost pacing (sandbox only) and the email digest.
 */
import { strToU8, zipSync } from 'fflate';
import {
  engageFor,
  ENGAGE,
  isConnectorError,
  type InboxItem,
  type MediaReader,
  type MetricSample,
  type PlatformId,
  type ReplyRequest,
} from '@md/connectors';
import { ROLES, ROLE_PERMISSIONS, type Permission } from '@md/core';
import type { KeyRing } from '@md/core/crypto';
import { Prisma, withTenant, type Db, type TenantTx } from '@md/db';
import {
  boostTransition,
  buildReportModel,
  expectedSpend,
  guessPriority,
  inQuietHours,
  nextRun,
  reportHtml,
  reportXlsx,
  slaDue,
  tableCsv,
  type QuietHours,
  type RecurrenceRule,
  type ReportDefinition,
  type ReportModel,
} from '@md/engage';
import {
  emit,
  loadChannelAuth,
  noticeEmail,
  notifyEvent,
  notifyMany,
  triggerPublish,
  type NotifyDeps,
  type PlatformApps,
  type Queues,
} from '@md/publishing';
import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';

export interface EngageDeps {
  db: Db;
  keys: KeyRing;
  apps: PlatformApps;
  media: MediaReader;
  queues: Pick<Queues, 'publish'>;
  redis?: Pick<Redis, 'publish'> | undefined;
  notify: NotifyDeps;
  log: {
    info(o: object, m: string): void;
    warn(o: object, m: string): void;
    error(o: object, m: string): void;
  };
  now?: () => Date;
  /** outbound webhook inbox.message_received */
  onInboxMessages?: (
    tenantId: string,
    e: { channelId: string; workspaceId: string; count: number },
  ) => Promise<void>;
}

export interface ReportDeps extends EngageDeps {
  storage: {
    put(key: string, body: Buffer, contentType: string): Promise<void>;
    presignGet(
      key: string,
      o: { expiresS: number; filename?: string; contentType?: string },
    ): Promise<string>;
  };
  pdf: (html: string) => Promise<Buffer>;
  /** outbound webhook report.ready */
  onReportReady?: (
    tenantId: string,
    e: { runId: string; workspaceId: string | null; title: string },
  ) => Promise<void>;
}

const DAY = 86_400_000;
const nowOf = (d: { now?: (() => Date) | undefined }) => d.now?.() ?? new Date();
const dayStart = (t: Date) => new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()));

/** People in a workspace whose role has `perm` (memberships are read under RLS). */
export async function membersWith(
  tx: TenantTx,
  tenantId: string,
  workspaceId: string,
  perm: Permission,
): Promise<string[]> {
  const roles = ROLES.filter((r) => r !== 'super_admin' && ROLE_PERMISSIONS[r].has(perm));
  const rows = await tx.membership.findMany({
    where: { tenantId, role: { in: roles }, OR: [{ workspaceId }, { workspaceId: null }] },
    select: { userId: true },
  });
  return [...new Set(rows.map((m) => m.userId))];
}

/** Plain-language reason for a failed platform call. Never includes tokens or raw platform payloads. */
/** Sample channels (seeded demo data) have no account behind them, so nothing can be sent through them. */
class SampleChannelError extends Error {
  constructor() {
    super('sample channel');
  }
}

export function plainError(e: unknown): { kind: string; message: string } {
  if (e instanceof SampleChannelError)
    return {
      kind: 'sample',
      message:
        'This is a sample channel with no real account behind it, so replies cannot be sent. Connect a real channel to reply.',
    };
  if (isConnectorError(e)) {
    const m: Record<string, string> = {
      auth: 'The connection to this account has expired. Reconnect the channel, then retry.',
      permission: 'MediaDispatch no longer has permission to reply here. Reconnect the channel, then retry.',
      validation: 'The platform refused this reply. Check the text and retry.',
      policy: 'The platform refused this reply under its rules.',
      rate_limit: 'The platform asked us to slow down. Retry in a few minutes.',
      quota: "The platform's daily limit is used up. Retry tomorrow.",
      platform: 'The platform had a problem. Retry in a few minutes.',
      network:
        'We could not reach the platform. It may or may not have received the reply: check before retrying.',
    };
    return { kind: e.kind, message: m[e.kind] ?? 'The platform refused this reply.' };
  }
  if (e instanceof Error && /token/i.test(e.message))
    return { kind: 'auth', message: 'This channel has no working connection. Connect it, then retry.' };
  return { kind: 'internal', message: 'Something went wrong while sending. Retry, or contact support.' };
}

// ── Unified Inbox: send a reply ──────────────────────────────────────────────────────────────────────────────

/** Sends one queued reply. Returns the new status ('sent', 'failed' or 'skipped'). */
export async function runReply(d: EngageDeps, tenantId: string, messageId: string): Promise<string> {
  const now = nowOf(d);
  const loaded = await withTenant(d.db, tenantId, async (tx) => {
    const m = await tx.inboxMessage.findFirst({
      where: { id: messageId, direction: 'outbound' },
      include: { thread: true },
    });
    if (!m || m.status !== 'queued') return null;
    const ch = await tx.channel.findFirst({ where: { id: m.thread.channelId, deletedAt: null } });
    if (!ch) return { m, ch: null, lastIn: null };
    const lastIn = await tx.inboxMessage.findFirst({
      where: { threadId: m.threadId, direction: 'inbound' },
      orderBy: { sentAt: 'desc' },
    });
    return { m, ch, lastIn };
  });
  if (!loaded) return 'skipped';
  const { m, ch, lastIn } = loaded;
  const t = m.thread;
  let status: 'sent' | 'failed';
  let externalId: string | null = null;
  let error: { kind: string; message: string } | null = null;
  try {
    if (!ch) throw new Error('channel removed (no token)');
    if ((ch.capabilities as { sample?: boolean } | null)?.sample) throw new SampleChannelError();
    const auth = await withTenant(d.db, tenantId, (tx) => loadChannelAuth(tx, d.keys, tenantId, ch.id));
    const platform = ch.platform as PlatformId;
    const kind = t.kind as InboxItem['kind'];
    const replyTo =
      kind === 'whatsapp'
        ? t.externalThreadId
        : kind === 'direct_message'
          ? (lastIn?.authorExternalId ?? null)
          : (lastIn?.externalId ?? t.externalThreadId);
    if (!replyTo) throw new Error('no recipient token');
    const [tplName, tplLang] = m.template?.split(':') ?? [];
    const req: ReplyRequest = {
      kind,
      threadId: t.externalThreadId,
      replyTo,
      text: m.body,
      ...(tplName && tplLang ? { template: { name: tplName, language: tplLang } } : {}),
      ...((m.error as { humanAgent?: boolean } | null)?.humanAgent ? { humanAgent: true } : {}),
    };
    const res = await engageFor(platform, 'reply').reply!(auth, d.apps.context(platform, d.media), req);
    externalId = res.externalId;
    status = 'sent';
  } catch (e) {
    error = plainError(e);
    status = 'failed';
    d.log.warn({ messageId, kind: error.kind }, 'inbox reply failed');
  }
  await withTenant(d.db, tenantId, (tx) =>
    tx.inboxMessage.update({
      where: { id: messageId },
      data: {
        status,
        externalId,
        sentAt: status === 'sent' ? now : m.sentAt,
        error: error ? { ...error, at: now.toISOString() } : Prisma.DbNull,
      },
    }),
  );
  if (status === 'failed' && m.sentById)
    await notifyMany(d.notify, tenantId, [m.sentById], {
      event: 'inbox.reply_failed',
      severity: 'warning',
      title: 'A reply was not sent',
      body: error!.message,
      link: `/inbox/all-messages?thread=${t.id}`,
      workspaceId: t.workspaceId,
    });
  await emit(d.redis, tenantId, { type: 'inbox.updated', workspaceId: t.workspaceId, id: t.id });
  return status;
}

// ── Unified Inbox: pull new comments and messages ────────────────────────────────────────────────────────────

interface SyncState {
  enabled?: boolean;
  lastSyncAt?: string;
  lastError?: string | null;
}

async function channelFor(d: EngageDeps, tenantId: string, channelId: string) {
  return withTenant(d.db, tenantId, async (tx) => {
    const ch = await tx.channel.findFirst({ where: { id: channelId, deletedAt: null } });
    if (!ch) return null;
    const posts = await tx.postVersion.findMany({
      where: {
        channelId,
        externalId: { not: null },
        publishedAt: { gte: new Date(nowOf(d).getTime() - 28 * DAY) },
      },
      select: { id: true, externalId: true },
      orderBy: { publishedAt: 'desc' },
      take: 50,
    });
    return { ch, posts };
  });
}

/** Pulls inbox items for one channel and files them into threads. Returns how many new messages arrived. */
export async function syncInbox(d: EngageDeps, tenantId: string, channelId: string): Promise<number> {
  const now = nowOf(d);
  const found = await channelFor(d, tenantId, channelId);
  if (!found) return 0;
  const { ch, posts } = found;
  const platform = ch.platform as PlatformId;
  const state = (ch.inboxSync ?? {}) as SyncState;
  if (!ENGAGE[platform]?.inbox) return 0;
  if (platform === 'x' && !state.enabled) return 0; // X reads are paid per request: off until switched on
  const since = state.lastSyncAt ? new Date(state.lastSyncAt) : new Date(now.getTime() - 7 * DAY);
  let items: InboxItem[];
  try {
    const auth = await withTenant(d.db, tenantId, (tx) => loadChannelAuth(tx, d.keys, tenantId, channelId));
    items = await ENGAGE[platform]!.inbox!(auth, d.apps.context(platform, d.media), {
      since,
      posts: posts.map((p) => p.externalId!),
    });
  } catch (e) {
    const err = plainError(e);
    await withTenant(d.db, tenantId, (tx) =>
      tx.channel.update({
        where: { id: channelId },
        data: { inboxSync: { ...state, lastError: err.kind } },
      }),
    );
    d.log.warn({ channelId, kind: err.kind }, 'inbox sync failed');
    return 0;
  }
  const added = await fileItems(d, tenantId, ch, items, now);
  await withTenant(d.db, tenantId, (tx) =>
    tx.channel.update({
      where: { id: channelId },
      data: { inboxSync: { ...state, lastSyncAt: now.toISOString(), lastError: null } },
    }),
  );
  if (added) {
    await emit(d.redis, tenantId, { type: 'inbox.updated', workspaceId: ch.workspaceId, id: channelId });
    await d.onInboxMessages?.(tenantId, { channelId, workspaceId: ch.workspaceId, count: added });
  }
  return added;
}

/** Files items into threads (one per comment thread or conversation); duplicates are ignored. */
export async function fileItems(
  d: Pick<EngageDeps, 'db'>,
  tenantId: string,
  ch: { id: string; workspaceId: string },
  items: InboxItem[],
  now: Date,
): Promise<number> {
  const groups = new Map<string, InboxItem[]>();
  for (const it of items) groups.set(it.threadId, [...(groups.get(it.threadId) ?? []), it]);
  let added = 0;
  for (const [threadKey, list] of groups) {
    list.sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime());
    added += await withTenant(d.db, tenantId, async (tx) => {
      const first = list[0]!;
      let t = await tx.inboxThread.findUnique({
        where: { channelId_externalThreadId: { channelId: ch.id, externalThreadId: threadKey } },
      });
      t ??= await tx.inboxThread.create({
        data: {
          tenantId,
          workspaceId: ch.workspaceId,
          channelId: ch.id,
          kind: first.kind,
          externalThreadId: threadKey,
          externalObjectId: first.objectId ?? null,
          subject: first.text.slice(0, 120),
          priority: guessPriority(list.map((i) => i.text).join(' ')),
          lastMessageAt: first.sentAt,
        },
      });
      const res = await tx.inboxMessage.createMany({
        data: list.map((i) => ({
          tenantId,
          threadId: t.id,
          direction: i.fromBusiness ? ('outbound' as const) : ('inbound' as const),
          externalId: i.externalId,
          body: i.text,
          authorName: i.authorName,
          authorExternalId: i.authorId ?? null,
          sentAt: i.sentAt,
          status: i.fromBusiness ? 'sent' : 'received',
        })),
        skipDuplicates: true,
      });
      if (!res.count) return 0;
      const inbound = list.filter((i) => !i.fromBusiness);
      const lastIn = inbound.at(-1);
      const last = list.at(-1)!;
      const messaging = t.kind === 'direct_message' || t.kind === 'whatsapp';
      await tx.inboxThread.update({
        where: { id: t.id },
        data: {
          lastMessageAt: last.sentAt > t.lastMessageAt ? last.sentAt : t.lastMessageAt,
          ...(lastIn
            ? {
                unread: { increment: Math.min(res.count, inbound.length) },
                status: 'open',
                slaDueAt: t.slaDueAt ?? slaDue(lastIn.sentAt, t.priority as Parameters<typeof slaDue>[1]),
                ...(messaging ? { windowExpiresAt: new Date(lastIn.sentAt.getTime() + DAY) } : {}),
              }
            : {}),
          updatedAt: now,
        },
      });
      return res.count;
    });
  }
  return added;
}

// ── Analytics: pull metrics ──────────────────────────────────────────────────────────────────────────────────

/**
 * Pulls the last 3 days of account metrics (daily, additive: replaced day by day) and today's lifetime snapshot of
 * each recent post (one row per post and metric per day). Returns the number of rows written.
 */
export async function syncInsights(d: EngageDeps, tenantId: string, channelId: string): Promise<number> {
  const now = nowOf(d);
  const found = await channelFor(d, tenantId, channelId);
  if (!found) return 0;
  const { ch, posts } = found;
  const platform = ch.platform as PlatformId;
  if (!ENGAGE[platform]?.insights) return 0;
  let samples: MetricSample[];
  try {
    const auth = await withTenant(d.db, tenantId, (tx) => loadChannelAuth(tx, d.keys, tenantId, channelId));
    samples = await ENGAGE[platform]!.insights!(auth, d.apps.context(platform, d.media), {
      since: new Date(dayStart(now).getTime() - 3 * DAY),
      until: now,
      posts: posts.map((p) => p.externalId!),
    });
  } catch (e) {
    d.log.warn({ channelId, kind: plainError(e).kind }, 'insights sync failed');
    return 0;
  }
  return storeSamples(d, tenantId, ch, posts, samples, now);
}

export async function storeSamples(
  d: Pick<EngageDeps, 'db'>,
  tenantId: string,
  ch: { id: string; workspaceId: string },
  posts: { id: string; externalId: string | null }[],
  samples: MetricSample[],
  now: Date,
): Promise<number> {
  const byExt = new Map(posts.map((p) => [p.externalId, p.id]));
  const today = dayStart(now);
  const account = samples.filter((s) => !s.externalPostId && Number.isFinite(s.value));
  const perPost = samples.filter(
    (s) => s.externalPostId && byExt.has(s.externalPostId) && Number.isFinite(s.value),
  );
  return withTenant(d.db, tenantId, async (tx) => {
    let n = 0;
    if (account.length) {
      const days = [...new Set(account.map((s) => dayStart(s.time).getTime()))];
      await tx.metric.deleteMany({
        where: {
          channelId: ch.id,
          postVersionId: null,
          name: { in: [...new Set(account.map((s) => s.name))] },
          time: { in: days.map((t) => new Date(t)) },
        },
      });
      // Several samples of the same day and metric are summed (daily values are additive).
      const sum = new Map<string, number>();
      for (const s of account) {
        const k = `${dayStart(s.time).getTime()}|${s.name}`;
        sum.set(k, (sum.get(k) ?? 0) + s.value);
      }
      const r = await tx.metric.createMany({
        data: [...sum].map(([k, value]) => {
          const [t, name] = k.split('|');
          return {
            time: new Date(Number(t)),
            tenantId,
            channelId: ch.id,
            workspaceId: ch.workspaceId,
            name: name!,
            value,
          };
        }),
      });
      n += r.count;
    }
    if (perPost.length) {
      const ids = [...new Set(perPost.map((s) => byExt.get(s.externalPostId!)!))];
      await tx.metric.deleteMany({ where: { channelId: ch.id, postVersionId: { in: ids }, time: today } });
      // Lifetime snapshots: keep the largest value seen for each post and metric today.
      const best = new Map<string, number>();
      for (const s of perPost) {
        const k = `${byExt.get(s.externalPostId!)}|${s.name}`;
        best.set(k, Math.max(best.get(k) ?? 0, s.value));
      }
      const r = await tx.metric.createMany({
        data: [...best].map(([k, value]) => {
          const [postVersionId, name] = k.split('|');
          return {
            time: today,
            tenantId,
            channelId: ch.id,
            workspaceId: ch.workspaceId,
            postVersionId,
            name: name!,
            value,
          };
        }),
      });
      n += r.count;
    }
    return n;
  });
}

// ── Analytics: build a report file ───────────────────────────────────────────────────────────────────────────

const TYPES = {
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'application/zip',
} as const;

/** CSV reports are a zip with one CSV per table plus the headline figures. */
export function reportCsvZip(m: ReportModel): Buffer {
  const files: Record<string, Uint8Array> = {
    'summary.csv': strToU8(
      tableCsv({
        title: 'summary',
        columns: [
          { key: 'label', label: m.locale === 'fr' ? 'Indicateur' : 'Measure' },
          { key: 'value', label: m.locale === 'fr' ? 'Valeur' : 'Value' },
          { key: 'change', label: m.locale === 'fr' ? 'Évolution' : 'Change' },
        ],
        rows: m.kpis.map((k) => ({ label: k.label, value: k.value, change: k.change ?? '' })),
      }),
    ),
  };
  m.tables.forEach((t, i) => {
    const slug =
      t.title
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'table';
    files[`${String(i + 1).padStart(2, '0')}-${slug}.csv`] = strToU8(tableCsv(t));
  });
  return Buffer.from(zipSync(files, { level: 6 }));
}

/** Builds one report run. Returns its final status. */
export async function runReportJob(d: ReportDeps, tenantId: string, runId: string): Promise<string> {
  const now = nowOf(d);
  const job = await withTenant(d.db, tenantId, async (tx) => {
    const run = await tx.reportRun.findFirst({ where: { id: runId } });
    if (!run || (run.status !== 'queued' && run.status !== 'running')) return null;
    await tx.reportRun.update({ where: { id: runId }, data: { status: 'running' } });
    const report = run.reportId ? await tx.report.findFirst({ where: { id: run.reportId } }) : null;
    const ws = await tx.workspace.findFirst({ where: { id: run.workspaceId }, select: { name: true } });
    const tenant = await tx.tenant.findFirst({ where: { id: tenantId }, select: { defaultCurrency: true } });
    const campaigns = await tx.campaign.findMany({
      where: { workspaceId: run.workspaceId },
      select: { id: true, name: true },
    });
    const def = (run.definition ?? report?.definition) as ReportDefinition | null;
    const name = run.name ?? report?.name ?? undefined;
    const locale = ((run.definition ? run.locale : report?.locale) ?? 'en') === 'fr' ? 'fr' : 'en';
    if (!def) return { run, report, model: null };
    const model = await buildReportModel(tx as never, {
      workspaceId: run.workspaceId,
      workspaceName: ws?.name ?? '',
      name,
      def,
      locale,
      currency: tenant?.defaultCurrency ?? 'XAF',
      now,
      campaigns: new Map(campaigns.map((c) => [c.id, c.name])),
    });
    return { run, report, model };
  });
  if (!job) return 'skipped';
  const { run, report } = job;
  try {
    if (!job.model) throw new Error('report has no definition');
    const fmt = (run.format in TYPES ? run.format : 'pdf') as keyof typeof TYPES;
    const body =
      fmt === 'pdf'
        ? await d.pdf(reportHtml(job.model))
        : fmt === 'xlsx'
          ? await reportXlsx(job.model)
          : reportCsvZip(job.model);
    const key = `reports/${tenantId}/${runId}.${fmt === 'csv' ? 'zip' : fmt}`;
    await d.storage.put(key, body, TYPES[fmt]);
    await withTenant(d.db, tenantId, (tx) =>
      tx.reportRun.update({
        where: { id: runId },
        data: {
          status: 'done',
          storageKey: key,
          sizeBytes: body.length,
          finishedAt: nowOf(d),
          error: Prisma.DbNull,
        },
      }),
    );
    const title = job.model.title;
    if (report?.recipients.length && run.trigger === 'schedule') {
      // Scheduled reports: each recipient gets a private link that works for 7 days.
      const url = await d.storage.presignGet(key, {
        expiresS: 7 * 86_400,
        filename: `${title.replace(/[^\w\- ]+/g, '').trim() || 'report'}.${fmt === 'csv' ? 'zip' : fmt}`,
        contentType: TYPES[fmt],
      });
      for (const to of report.recipients) {
        const mail = noticeEmail(
          { body: `${title}: ${job.model.period.from} to ${job.model.period.to}.` },
          d.notify.publicWebUrl,
        );
        await d.notify.mailer
          .send({
            to,
            template: 'report.scheduled',
            subject: title,
            text: `${mail.text}\n\nDownload (link valid for 7 days): ${url}`,
            html: `${mail.html}<p><a href="${esc(url)}">Download the report</a> (link valid for 7 days)</p>`,
          })
          .catch((err: unknown) => d.log.warn({ err, runId }, 'report email not sent'));
      }
    }
    if (run.createdBy)
      await notifyMany(d.notify, tenantId, [run.createdBy], {
        event: 'report.ready',
        severity: 'info',
        title: 'Your report is ready',
        body: `${title} is ready to download.`,
        link: `/analytics/report-builder-scheduled-reports?run=${runId}`,
        workspaceId: run.workspaceId,
      });
    await emit(d.redis, tenantId, { type: 'report.updated', workspaceId: run.workspaceId, id: runId });
    await d.onReportReady?.(tenantId, { runId, workspaceId: run.workspaceId, title });
    return 'done';
  } catch (e) {
    d.log.error({ err: e, runId }, 'report failed');
    await withTenant(d.db, tenantId, (tx) =>
      tx.reportRun.update({
        where: { id: runId },
        data: {
          status: 'failed',
          finishedAt: nowOf(d),
          error: {
            message: 'The report could not be built. Try again, or contact support if it keeps failing.',
          },
        },
      }),
    );
    await emit(d.redis, tenantId, { type: 'report.updated', workspaceId: run.workspaceId, id: runId });
    return 'failed';
  }
}

/** A saved report is due: queue a run and move its next time on. Returns the new run id. */
export async function queueScheduledReport(
  d: Pick<EngageDeps, 'db' | 'now'>,
  tenantId: string,
  reportId: string,
) {
  const now = nowOf(d);
  return withTenant(d.db, tenantId, async (tx) => {
    const r = await tx.report.findFirst({ where: { id: reportId, deletedAt: null } });
    if (!r?.nextRunAt || r.nextRunAt > now) return null;
    const schedule = (r.definition as { schedule?: RecurrenceRule }).schedule;
    const next = schedule ? nextRun(schedule, now, 0) : null;
    await tx.report.update({ where: { id: r.id }, data: { lastRunAt: now, nextRunAt: next } });
    const run = await tx.reportRun.create({
      data: {
        tenantId,
        workspaceId: r.workspaceId,
        reportId: r.id,
        format: r.format,
        trigger: 'schedule',
        createdBy: r.createdBy,
      },
    });
    return run.id;
  });
}

// ── Calendar: recurring posts ────────────────────────────────────────────────────────────────────────────────

const idemKey = (versionId: string, revision: number) =>
  createHash('sha256').update(`${versionId}:${revision}`).digest('hex');

/**
 * Makes the next copy of a recurring post and schedules it at the rule's next time. When an approval workflow applies
 * and the original's current revision is not approved, the copy is left as a draft and its creator is told.
 */
export async function runRecurring(
  d: EngageDeps,
  tenantId: string,
  recurringId: string,
): Promise<'scheduled' | 'needs_approval' | 'stopped' | 'skipped'> {
  const now = nowOf(d);
  const out = await withTenant(d.db, tenantId, async (tx) => {
    const r = await tx.recurringPost.findFirst({ where: { id: recurringId, active: true } });
    if (!r?.nextRunAt || r.nextRunAt.getTime() > now.getTime() + 15 * 60_000) return null;
    const runAt = r.nextRunAt.getTime() < now.getTime() ? now : r.nextRunAt;
    const rule = r.rule as unknown as RecurrenceRule;
    const next = nextRun(rule, r.nextRunAt, r.runs + 1);
    const src = await tx.masterPost.findFirst({
      where: { id: r.masterPostId, deletedAt: null },
      include: { versions: true, media: true },
    });
    if (!src || !src.versions.length) {
      await tx.recurringPost.update({ where: { id: r.id }, data: { active: false, nextRunAt: null } });
      return { status: 'stopped' as const, r, jobs: [], postId: null, runAt };
    }
    const workflows = await tx.approvalWorkflow.findMany({
      where: { workspaceId: r.workspaceId, active: true },
    });
    const applies = workflows.some((w) => {
      const t = w.appliesTo as { scope?: string; platforms?: string[] };
      if (t.scope === 'campaign') return !!src.campaignId;
      if (t.scope === 'platforms') return src.versions.some((v) => t.platforms?.includes(v.platform));
      return true;
    });
    const approved =
      !applies ||
      !!(await tx.approval.findFirst({
        where: { masterPostId: src.id, status: 'approved', postRevision: src.revision },
      }));
    const copy = await tx.masterPost.create({
      data: {
        tenantId,
        workspaceId: src.workspaceId,
        campaignId: src.campaignId,
        title: src.title,
        body: src.body,
        link: src.link,
        hashtags: src.hashtags,
        mentions: src.mentions,
        location: src.location ?? Prisma.DbNull,
        cta: src.cta,
        aiAssisted: src.aiAssisted,
        aiDisclosure: src.aiDisclosure,
        status: approved ? 'scheduled' : 'draft',
        createdBy: r.createdBy ?? src.createdBy,
      },
    });
    const versionIds = new Map<string, string>();
    const jobs: string[] = [];
    for (const v of src.versions) {
      const nv = await tx.postVersion.create({
        data: {
          tenantId,
          masterPostId: copy.id,
          channelId: v.channelId,
          platform: v.platform,
          body: v.body,
          options: v.options ?? {},
          linked: v.linked,
          status: approved ? 'queued' : 'draft',
          createdBy: copy.createdBy,
        },
      });
      versionIds.set(v.id, nv.id);
      if (approved) {
        const job = await tx.publishJob.create({
          data: {
            tenantId,
            postVersionId: nv.id,
            idempotencyKey: idemKey(nv.id, 1),
            nextRunAt: runAt,
            revision: 1,
          },
        });
        jobs.push(job.id);
      }
    }
    for (const m of src.media)
      await tx.postMedia.create({
        data: {
          tenantId,
          masterPostId: copy.id,
          postVersionId: m.postVersionId ? (versionIds.get(m.postVersionId) ?? null) : null,
          mediaAssetId: m.mediaAssetId,
          position: m.position,
          crop: m.crop ?? Prisma.DbNull,
          altText: m.altText,
          createdBy: copy.createdBy,
        },
      });
    if (approved)
      await tx.schedule.create({
        data: {
          tenantId,
          masterPostId: copy.id,
          runAt,
          timezone: rule.tz ?? 'Africa/Douala',
          createdBy: copy.createdBy,
        },
      });
    await tx.postEvent.create({
      data: {
        tenantId,
        masterPostId: copy.id,
        type: approved ? 'scheduled' : 'created',
        fromStatus: null,
        toStatus: approved ? 'scheduled' : 'draft',
        actorId: null,
        data: { recurringId: r.id, from: src.id, run: r.runs + 1, runAt: runAt.toISOString() },
      },
    });
    await tx.recurringPost.update({
      where: { id: r.id },
      data: { runs: { increment: 1 }, lastRunAt: now, nextRunAt: next, active: !!next },
    });
    return {
      status: approved ? ('scheduled' as const) : ('needs_approval' as const),
      r,
      jobs,
      postId: copy.id,
      runAt,
    };
  });
  if (!out) return 'skipped';
  for (const id of out.jobs)
    await triggerPublish(d.queues as Queues, { tenantId, publishJobId: id }, out.runAt, now);
  if (out.status === 'needs_approval' && out.r.createdBy)
    await notifyMany(d.notify, tenantId, [out.r.createdBy], {
      event: 'approval.requested',
      severity: 'warning',
      title: 'A recurring post needs approval',
      body: 'The next copy of a recurring post was not scheduled because the original is not approved. Send it for approval, then schedule it.',
      link: `/compose/master-post?post=${out.postId}`,
      workspaceId: out.r.workspaceId,
    });
  if (out.postId)
    await emit(d.redis, tenantId, { type: 'post.updated', workspaceId: out.r.workspaceId, id: out.postId });
  return out.status;
}

// ── Approvals: overdue reminders ─────────────────────────────────────────────────────────────────────────────

/** Reminds the people who can decide the current step of an overdue approval (at most once a day). */
export async function remindApproval(d: EngageDeps, tenantId: string, approvalId: string): Promise<number> {
  const now = nowOf(d);
  const who = await withTenant(d.db, tenantId, async (tx) => {
    const a = await tx.approval.findFirst({
      where: { id: approvalId, status: 'pending' },
      include: { steps: true },
    });
    if (!a?.dueAt || a.dueAt > now) return null;
    if (a.remindedAt && now.getTime() - a.remindedAt.getTime() < DAY) return null;
    const step = a.steps.find((s) => s.position === a.currentStep);
    const ws =
      a.workspaceId ?? (await tx.masterPost.findFirst({ where: { id: a.masterPostId } }))?.workspaceId;
    if (!step || !ws) return null;
    let ids: string[] = [];
    if (step.approverUserId) ids = [step.approverUserId];
    else if (step.approverRole) {
      const ms = await tx.membership.findMany({
        where: { tenantId, role: step.approverRole, OR: [{ workspaceId: ws }, { workspaceId: null }] },
        select: { userId: true },
      });
      ids = ms.map((m) => m.userId);
    } else if (a.createdBy) ids = [a.createdBy]; // guest step: remind the requester to chase the guest
    await tx.approval.update({ where: { id: a.id }, data: { remindedAt: now } });
    return { ids, ws, postId: a.masterPostId, guest: !!step.guestEmail };
  });
  if (!who) return 0;
  return notifyMany(d.notify, tenantId, who.ids, {
    event: 'approval.overdue',
    severity: 'warning',
    title: 'An approval is overdue',
    body: who.guest
      ? 'The guest reviewer has not answered yet. Send a reminder or a new review link.'
      : 'A post is waiting for your decision and is past its due time.',
    link: `/approvals/my-approvals?post=${who.postId}`,
    workspaceId: who.ws,
  });
}

// ── Unified Inbox: SLA breaches ──────────────────────────────────────────────────────────────────────────────

/** Tells the assignee (or the people who assign conversations) that a conversation is past its response time. */
export async function slaBreach(d: EngageDeps, tenantId: string, threadId: string): Promise<number> {
  const now = nowOf(d);
  const t = await withTenant(d.db, tenantId, async (tx) => {
    const th = await tx.inboxThread.findFirst({ where: { id: threadId, status: 'open' } });
    if (!th?.slaDueAt || th.slaDueAt > now) return null;
    const base = th.assigneeId
      ? [th.assigneeId]
      : await membersWith(tx, tenantId, th.workspaceId, 'inbox:assign');
    return { th, base };
  });
  if (!t) return 0;
  return notifyEvent(d.notify, tenantId, t.th.workspaceId, t.base, {
    event: 'inbox.sla_breach',
    severity: t.th.priority === 'urgent' ? 'critical' : 'warning',
    title: 'A conversation is past its response time',
    body: `"${(t.th.subject ?? '').slice(0, 80)}" has waited longer than its ${t.th.priority} response time.`,
    link: `/inbox/all-messages?thread=${t.th.id}`,
  });
}

// ── Boost & Paid Ads: pacing (sandbox only) ──────────────────────────────────────────────────────────────────

/**
 * Moves approved boosts through their run. This build never spends real money: a boost not created in sandbox mode
 * is failed with a clear reason (live ad spend needs the CVO's go-ahead and a configured ad account). Sandbox boosts
 * launch at their start time, record spend paced evenly with simulated results, and complete at their end time.
 */
export async function paceBoost(d: EngageDeps, tenantId: string, boostId: string): Promise<string> {
  const now = nowOf(d);
  const sys = { id: 'system', canApprove: false, system: true };
  const res = await withTenant(d.db, tenantId, async (tx) => {
    const b = await tx.adBoost.findFirst({ where: { id: boostId, status: { in: ['approved', 'running'] } } });
    if (!b) return null;
    const ext = (b.external ?? {}) as { sandbox?: boolean };
    if (ext.sandbox !== true) {
      const to = boostTransition(b.status, 'fail', sys, b.requestedBy);
      await tx.adBoost.update({
        where: { id: b.id },
        data: {
          status: to,
          error: { message: 'Live ad spend is not switched on in this version. Nothing was spent.' },
        },
      });
      return { b, status: to, event: 'boost.failed' as const };
    }
    if (b.status === 'approved') {
      if (b.startAt > now) return { b, status: b.status, event: null };
      const to = boostTransition(b.status, 'launch', sys, b.requestedBy);
      await tx.adBoost.update({
        where: { id: b.id },
        data: { status: to, external: { ...ext, sandbox: true, launchedAt: now.toISOString() } },
      });
      return { b, status: to, event: null };
    }
    const budget = Number(b.budgetMinor);
    const spend = expectedSpend({ budgetMinor: budget, startAt: b.startAt, endAt: b.endAt }, now);
    // Simulated delivery: roughly 1.2 people reached per XAF 1 with 4% engaging (labelled sandbox in the app).
    const reach = Math.round(spend * 1.2);
    const done = b.endAt <= now;
    const to = done ? boostTransition(b.status, 'complete', sys, b.requestedBy) : b.status;
    await tx.adBoost.update({
      where: { id: b.id },
      data: {
        status: to,
        spendMinor: BigInt(spend),
        results: {
          sandbox: true,
          reach,
          impressions: Math.round(reach * 1.6),
          engagements: Math.round(reach * 0.04),
          updatedAt: now.toISOString(),
        },
      },
    });
    return { b, status: to, event: done ? ('boost.completed' as const) : null };
  });
  if (!res) return 'skipped';
  if (res.event) {
    const failed = res.event === 'boost.failed';
    await notifyMany(
      d.notify,
      tenantId,
      [res.b.requestedBy, ...(res.b.approvedBy ? [res.b.approvedBy] : [])],
      {
        event: res.event,
        severity: failed ? 'critical' : 'info',
        title: failed ? 'A boost did not run' : 'A sandbox boost finished',
        body: failed
          ? 'Live ad spend is not switched on in this version, so the boost was stopped. Nothing was spent.'
          : 'The sandbox boost reached its end date. Its simulated results are in Boost & Paid Ads.',
        link: `/campaigns/boost-paid-ads?boost=${res.b.id}`,
        workspaceId: res.b.workspaceId,
      },
    );
  }
  await emit(d.redis, tenantId, { type: 'boost.updated', workspaceId: res.b.workspaceId, id: res.b.id });
  return res.status;
}

// ── Notifications: digest and emails held during quiet hours ─────────────────────────────────────────────────

/**
 * Sends one person's held emails as a single message: digest items once a day (from 07:00 in their time zone), and
 * items held for quiet hours once the quiet hours are over. Returns the number of items sent.
 */
export async function sendDigest(d: EngageDeps, tenantId: string, email: string): Promise<number> {
  const now = nowOf(d);
  const batch = await withTenant(d.db, tenantId, async (tx) => {
    const user = await tx.user.findFirst({ where: { email, deletedAt: null }, select: { quietHours: true } });
    const quiet = (user?.quietHours as QuietHours | null) ?? null;
    if (inQuietHours(quiet, now)) return null;
    const held = await tx.notificationDelivery.findMany({
      where: { channel: 'email', status: 'held', recipient: email },
      orderBy: { createdAt: 'asc' },
      take: 100,
    });
    const tz = quiet?.tz ?? 'Africa/Douala';
    const hour = Number(
      new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: tz }).format(now),
    );
    const due = held.filter(
      (h) => h.error !== 'digest' || (hour >= 7 && now.getTime() - h.createdAt.getTime() >= 60 * 60_000),
    );
    if (!due.length) return null;
    const notes = await tx.notification.findMany({
      where: { id: { in: due.map((h) => h.notificationId).filter((x): x is string => !!x) } },
      select: { id: true, title: true, body: true, link: true },
    });
    return { due, notes };
  });
  if (!batch) return 0;
  const lines = batch.notes.map((n) => `• ${n.title}: ${n.body}`);
  const base = d.notify.publicWebUrl;
  let status = 'sent';
  try {
    await d.notify.mailer.send({
      to: email,
      template: 'notify.digest',
      subject: `MediaDispatch: ${batch.notes.length} update${batch.notes.length === 1 ? '' : 's'}`,
      text: `${lines.join('\n')}\n\n${base}/notifications\n\nChange which emails you get: ${base}/notifications/settings`,
      html: `<ul>${batch.notes
        .map((n) => `<li><strong>${esc(n.title)}</strong>: ${esc(n.body)}</li>`)
        .join(
          '',
        )}</ul><p><a href="${esc(base)}/notifications">Open Notifications</a></p><p style="color:#5f6873;font-size:12px">Change which emails you get in Notifications › Settings.</p>`,
    });
  } catch (err) {
    d.log.warn({ err }, 'digest email not sent');
    status = 'failed';
  }
  await withTenant(d.db, tenantId, (tx) =>
    tx.notificationDelivery.updateMany({
      where: { id: { in: batch.due.map((h) => h.id) } },
      data:
        status === 'sent' ? { status, sentAt: now, provider: 'smtp' } : { status, error: 'mail_unavailable' },
    }),
  );
  return status === 'sent' ? batch.due.length : 0;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
