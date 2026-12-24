/**
 * Clients & Portfolio (3.4): one view over DigiSol's own division workspaces (internal) and client workspaces (Ad
 * Studio), with contracts, time and ad spend per client. Internal and client work are never mixed in totals.
 * Needs client:manage (organisation level); everything stays inside the organisation through RLS.
 */
import { AppError } from '@md/core';
import { withTenant, type TenantTx } from '@md/db';
import type { AppContext } from '../context.js';
import { audit } from './audit.js';
import { big, dateOnly, isoDay, memberNames, must, type EActor } from './engage-common.js';

const DAY = 86_400_000;

function monthRange(now: Date, month?: string) {
  const [y, m] = (month ?? isoDay(now).slice(0, 7)).split('-').map(Number) as [number, number];
  const from = new Date(Date.UTC(y, m - 1, 1));
  const to = new Date(Date.UTC(y, m, 0));
  return { from, to, month: `${y}-${String(m).padStart(2, '0')}` };
}

async function workspaceStats(tx: TenantTx, ids: string[], now: Date) {
  const since = new Date(now.getTime() - 30 * DAY);
  const { from, to } = monthRange(now);
  const [published, scheduled, approvals, inbox, spend, minutes] = await Promise.all([
    tx.masterPost.groupBy({
      by: ['workspaceId'],
      where: {
        workspaceId: { in: ids },
        status: { in: ['published', 'partially_published'] },
        updatedAt: { gte: since },
        deletedAt: null,
      },
      _count: true,
    }),
    tx.masterPost.groupBy({
      by: ['workspaceId'],
      where: { workspaceId: { in: ids }, status: 'scheduled', deletedAt: null },
      _count: true,
    }),
    tx.approval.groupBy({
      by: ['workspaceId'],
      where: { workspaceId: { in: ids }, status: 'pending' },
      _count: true,
    }),
    tx.inboxThread.groupBy({
      by: ['workspaceId'],
      where: { workspaceId: { in: ids }, status: { not: 'closed' } },
      _count: true,
    }),
    tx.adSpendEntry.groupBy({
      by: ['workspaceId', 'currency'],
      where: { workspaceId: { in: ids }, date: { gte: from, lte: to } },
      _sum: { amountMinor: true },
    }),
    tx.timeEntry.groupBy({
      by: ['workspaceId'],
      where: { workspaceId: { in: ids }, date: { gte: from, lte: to } },
      _sum: { minutes: true },
    }),
  ]);
  const n = <T extends { workspaceId: string | null; _count: number }>(rows: T[], id: string) =>
    rows.find((r) => r.workspaceId === id)?._count ?? 0;
  return (id: string) => ({
    published30d: n(published, id),
    scheduled: n(scheduled, id),
    pendingApprovals: n(approvals, id),
    openConversations: n(inbox, id),
    spendThisMonth: spend
      .filter((s) => s.workspaceId === id)
      .map((s) => ({ currency: s.currency, amountMinor: big(s._sum.amountMinor) })),
    hoursThisMonth:
      Math.round(((minutes.find((m) => m.workspaceId === id)?._sum.minutes ?? 0) / 60) * 10) / 10,
  });
}

export async function portfolio(ctx: AppContext, a: EActor) {
  must(a, 'client:manage');
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const ws = await tx.workspace.findMany({
      where: { tenantId: a.tenantId, deletedAt: null },
      orderBy: [{ type: 'asc' }, { name: 'asc' }],
    });
    const stats = await workspaceStats(
      tx,
      ws.map((w) => w.id),
      ctx.now(),
    );
    const contracts = await tx.clientContract.findMany({
      where: { workspaceId: { in: ws.map((w) => w.id) }, status: 'active' },
    });
    const rows = ws.map((w) => ({
      id: w.id,
      name: w.name,
      type: w.type,
      division: w.division,
      costCentre: w.costCentre,
      clientName: w.clientName,
      clientEmail: w.clientEmail,
      clientPhone: w.clientPhone,
      clientAddress: w.clientAddress,
      ...stats(w.id),
      contract: (() => {
        const c = contracts.find((x) => x.workspaceId === w.id);
        return c
          ? {
              id: c.id,
              name: c.name,
              endDate: c.endDate ? isoDay(c.endDate) : null,
              retainerMinor: big(c.retainerMinor),
              currency: c.currency,
              hoursIncluded: c.hoursIncluded,
            }
          : null;
      })(),
    }));
    const sum = (type: string) => {
      const r = rows.filter((x) => x.type === type);
      return {
        workspaces: r.length,
        published30d: r.reduce((s, x) => s + x.published30d, 0),
        pendingApprovals: r.reduce((s, x) => s + x.pendingApprovals, 0),
        openConversations: r.reduce((s, x) => s + x.openConversations, 0),
        hoursThisMonth: Math.round(r.reduce((s, x) => s + x.hoursThisMonth, 0) * 10) / 10,
      };
    };
    return { internal: sum('internal'), client: sum('client'), workspaces: rows };
  });
}

// ── Contracts ────────────────────────────────────────────────────────────────────────────────────────────────────

export interface ContractInput {
  workspaceId: string;
  name: string;
  startDate: string;
  endDate?: string | null | undefined;
  retainerMinor: number;
  currency: string;
  cycle: 'monthly' | 'quarterly' | 'one_off';
  hoursIncluded: number;
  status: 'draft' | 'active' | 'ended';
  notes?: string | null | undefined;
}

async function clientWorkspace(tx: TenantTx, tenantId: string, id: string) {
  const w = await tx.workspace.findFirst({ where: { id, tenantId, deletedAt: null } });
  if (!w) throw new AppError('not_found', 'workspace');
  if (w.type !== 'client')
    throw new AppError('validation_failed', 'contracts are for client workspaces', {
      workspaceId: 'not_client',
    });
  return w;
}

export async function listContracts(ctx: AppContext, a: EActor) {
  must(a, 'client:manage');
  const { from, to } = monthRange(ctx.now());
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const rows = await tx.clientContract.findMany({ orderBy: [{ status: 'asc' }, { startDate: 'desc' }] });
    const ws = await tx.workspace.findMany({
      where: { id: { in: rows.map((r) => r.workspaceId) } },
      select: { id: true, name: true, clientName: true },
    });
    const minutes = await tx.timeEntry.groupBy({
      by: ['workspaceId'],
      where: {
        workspaceId: { in: rows.map((r) => r.workspaceId) },
        date: { gte: from, lte: to },
        billable: true,
      },
      _sum: { minutes: true },
    });
    return rows.map((c) => {
      const used = (minutes.find((m) => m.workspaceId === c.workspaceId)?._sum.minutes ?? 0) / 60;
      return {
        id: c.id,
        workspaceId: c.workspaceId,
        workspaceName: ws.find((w) => w.id === c.workspaceId)?.name ?? '',
        clientName: ws.find((w) => w.id === c.workspaceId)?.clientName ?? null,
        name: c.name,
        startDate: isoDay(c.startDate),
        endDate: c.endDate ? isoDay(c.endDate) : null,
        retainerMinor: big(c.retainerMinor),
        currency: c.currency,
        cycle: c.cycle,
        hoursIncluded: c.hoursIncluded,
        hoursUsedThisMonth: Math.round(used * 10) / 10,
        overHours: c.hoursIncluded > 0 && used > c.hoursIncluded,
        status: c.status,
        notes: c.notes,
      };
    });
  });
}

export async function saveContract(ctx: AppContext, a: EActor, id: string | null, p: ContractInput) {
  must(a, 'client:manage');
  if (p.endDate && p.endDate < p.startDate)
    throw new AppError('validation_failed', 'end before start', { endDate: 'before_start' });
  const c = await withTenant(ctx.db, a.tenantId, async (tx) => {
    await clientWorkspace(tx, a.tenantId, p.workspaceId);
    if (p.status === 'active') {
      const other = await tx.clientContract.findFirst({
        where: { workspaceId: p.workspaceId, status: 'active', ...(id ? { id: { not: id } } : {}) },
      });
      if (other)
        throw new AppError('conflict', 'this client already has an active contract', {
          status: 'one_active',
        });
    }
    const data = {
      workspaceId: p.workspaceId,
      name: p.name,
      startDate: dateOnly(p.startDate),
      endDate: p.endDate ? dateOnly(p.endDate) : null,
      retainerMinor: BigInt(p.retainerMinor),
      currency: p.currency,
      cycle: p.cycle,
      hoursIncluded: p.hoursIncluded,
      status: p.status,
      notes: p.notes ?? null,
    };
    if (!id)
      return tx.clientContract.create({ data: { ...data, tenantId: a.tenantId, createdBy: a.userId } });
    if (!(await tx.clientContract.findFirst({ where: { id } }))) throw new AppError('not_found');
    return tx.clientContract.update({ where: { id }, data });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: p.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: id ? 'contract.updated' : 'contract.created',
    entityType: 'client_contract',
    entityId: c.id,
    data: { status: p.status, retainerMinor: p.retainerMinor, currency: p.currency },
    ...a.meta,
  });
  return { id: c.id };
}

// ── Time & ad spend ──────────────────────────────────────────────────────────────────────────────────────────────

export async function timeAndSpend(
  ctx: AppContext,
  a: EActor,
  q: { month?: string | undefined; workspaceId?: string | undefined },
) {
  must(a, 'client:manage');
  const { from, to, month } = monthRange(ctx.now(), q.month);
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const where = { date: { gte: from, lte: to }, ...(q.workspaceId ? { workspaceId: q.workspaceId } : {}) };
    const [time, spend, ws] = await Promise.all([
      tx.timeEntry.findMany({ where, orderBy: { date: 'desc' }, take: 500 }),
      tx.adSpendEntry.findMany({ where, orderBy: { date: 'desc' }, take: 500 }),
      tx.workspace.findMany({
        where: { tenantId: a.tenantId, deletedAt: null },
        select: { id: true, name: true, type: true },
      }),
    ]);
    const names = await memberNames(
      ctx,
      a.tenantId,
      time.map((t) => t.userId),
    );
    const wsName = (id: string) => ws.find((w) => w.id === id)?.name ?? '';
    return {
      month,
      time: time.map((t) => ({
        id: t.id,
        workspaceId: t.workspaceId,
        workspaceName: wsName(t.workspaceId),
        userId: t.userId,
        userName: names.get(t.userId) ?? null,
        date: isoDay(t.date),
        minutes: t.minutes,
        activity: t.activity,
        campaignId: t.campaignId,
        billable: t.billable,
        mine: t.userId === a.userId,
      })),
      spend: spend.map((s) => ({
        id: s.id,
        workspaceId: s.workspaceId,
        workspaceName: wsName(s.workspaceId),
        date: isoDay(s.date),
        platform: s.platform,
        amountMinor: big(s.amountMinor),
        currency: s.currency,
        campaignId: s.campaignId,
        boostId: s.boostId,
        source: s.source,
        note: s.note,
      })),
      byWorkspace: ws
        .map((w) => ({
          id: w.id,
          name: w.name,
          type: w.type,
          minutes: time.filter((t) => t.workspaceId === w.id).reduce((n, t) => n + t.minutes, 0),
          billableMinutes: time
            .filter((t) => t.workspaceId === w.id && t.billable)
            .reduce((n, t) => n + t.minutes, 0),
          spend: [...new Set(spend.filter((s) => s.workspaceId === w.id).map((s) => s.currency))].map(
            (cur) => ({
              currency: cur,
              amountMinor: spend
                .filter((s) => s.workspaceId === w.id && s.currency === cur)
                .reduce((n, s) => n + big(s.amountMinor), 0),
            }),
          ),
        }))
        .filter((w) => w.minutes || w.spend.length),
    };
  });
}

export async function addTime(
  ctx: AppContext,
  a: EActor,
  p: {
    workspaceId: string;
    date: string;
    minutes: number;
    activity: string;
    campaignId?: string | undefined;
    billable: boolean;
  },
) {
  must(a, 'client:manage');
  if (p.date > isoDay(ctx.now())) throw new AppError('validation_failed', 'future date', { date: 'future' });
  const t = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const w = await tx.workspace.findFirst({
      where: { id: p.workspaceId, tenantId: a.tenantId, deletedAt: null },
    });
    if (!w) throw new AppError('not_found', 'workspace');
    if (
      p.campaignId &&
      !(await tx.campaign.findFirst({ where: { id: p.campaignId, workspaceId: p.workspaceId } }))
    )
      throw new AppError('not_found', 'campaign');
    return tx.timeEntry.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: p.workspaceId,
        userId: a.userId,
        date: dateOnly(p.date),
        minutes: p.minutes,
        activity: p.activity,
        campaignId: p.campaignId ?? null,
        billable: w.type === 'client' ? p.billable : false,
      },
    });
  });
  return { id: t.id };
}

export async function deleteTime(ctx: AppContext, a: EActor, id: string) {
  must(a, 'client:manage');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const t = await tx.timeEntry.findFirst({ where: { id } });
    if (!t) throw new AppError('not_found');
    if (t.userId !== a.userId) throw new AppError('forbidden', 'only your own time');
    await tx.timeEntry.delete({ where: { id } });
  });
}

/** Ad spend is append-only (the database refuses UPDATE and DELETE); a correction is a negative entry with a note. */
export async function addSpend(
  ctx: AppContext,
  a: EActor,
  p: {
    workspaceId: string;
    date: string;
    platform: string;
    amountMinor: number;
    currency: string;
    campaignId?: string | undefined;
    note?: string | undefined;
  },
) {
  must(a, 'client:manage');
  if (p.amountMinor === 0) throw new AppError('validation_failed', 'amount', { amountMinor: 'zero' });
  if (p.amountMinor < 0 && !p.note?.trim())
    throw new AppError('validation_failed', 'corrections need a note', { note: 'required' });
  if (p.date > isoDay(ctx.now())) throw new AppError('validation_failed', 'future date', { date: 'future' });
  const s = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const w = await tx.workspace.findFirst({
      where: { id: p.workspaceId, tenantId: a.tenantId, deletedAt: null },
    });
    if (!w) throw new AppError('not_found', 'workspace');
    if (
      p.campaignId &&
      !(await tx.campaign.findFirst({ where: { id: p.campaignId, workspaceId: p.workspaceId } }))
    )
      throw new AppError('not_found', 'campaign');
    return tx.adSpendEntry.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: p.workspaceId,
        date: dateOnly(p.date),
        platform: p.platform,
        amountMinor: BigInt(p.amountMinor),
        currency: p.currency,
        campaignId: p.campaignId ?? null,
        source: 'manual',
        note: p.note ?? null,
        createdBy: a.userId,
      },
    });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: p.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'ad_spend.recorded',
    entityType: 'ad_spend_entry',
    entityId: s.id,
    data: { amountMinor: p.amountMinor, currency: p.currency, platform: p.platform },
    ...a.meta,
  });
  return { id: s.id };
}

/** Client Reports: report files made in client workspaces, newest first. */
export async function clientReports(ctx: AppContext, a: EActor) {
  must(a, 'client:manage');
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const ws = await tx.workspace.findMany({
      where: { tenantId: a.tenantId, type: 'client', deletedAt: null },
      select: { id: true, name: true, clientName: true },
    });
    const reports = await tx.report.findMany({
      where: { workspaceId: { in: ws.map((w) => w.id) }, deletedAt: null },
      select: {
        id: true,
        workspaceId: true,
        name: true,
        scheduleCron: true,
        nextRunAt: true,
        lastRunAt: true,
        recipients: true,
        format: true,
      },
    });
    const runs = await tx.reportRun.findMany({
      where: { workspaceId: { in: ws.map((w) => w.id) } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return {
      workspaces: ws,
      reports: reports.map((r) => ({
        ...r,
        recipients: r.recipients.length,
        workspaceName: ws.find((w) => w.id === r.workspaceId)?.name ?? '',
      })),
      runs: runs.map((r) => ({
        id: r.id,
        workspaceId: r.workspaceId,
        workspaceName: ws.find((w) => w.id === r.workspaceId)?.name ?? '',
        reportId: r.reportId,
        format: r.format,
        status: r.status,
        createdAt: r.createdAt,
        finishedAt: r.finishedAt,
      })),
    };
  });
}
