/**
 * Creative Studio (3.3). The released template library (220 masters) is core module data, shipped with the code in
 * @md/creative-library and read-only; a workspace sees DigiSol masters (internal) or Ad Studio masters (client).
 * Designs store only what the person changed (fields, photos, doodles); locked template parts cannot be edited by
 * construction. Brand Check runs on the data here and on every rendered frame in the editor and in the export
 * worker, which blocks the whole export on any failure.
 */
import { AppError } from '@md/core';
import { withTenant, type TenantTx } from '@md/db';
import {
  applyDocument,
  blocked,
  dataChecks,
  DesignDocument,
  filterMasters,
  library,
  newDocument,
  PRESETS,
  summary,
  validateAgainst,
  type Lang,
  type LibraryFilter,
  type Master,
  type PhotoFacts,
} from '@md/creative-library';
import {
  type AiImageRequest,
  estimateAiImage,
  type ExportRequest,
  IMAGE_PROVIDERS,
  withinBudget,
} from '@md/studio/plan';
import type { AppContext } from '../context.js';
import { audit } from './audit.js';
import type { Actor } from './channels.js';
import { getMedia } from './media.js';

const KEEP_VERSIONS = 50;

async function workspaceKind(tx: TenantTx, a: Actor): Promise<'internal' | 'client'> {
  const w = await tx.workspace.findUnique({ where: { id: a.workspaceId } });
  if (!w) throw new AppError('not_found');
  return w.type === 'client' ? 'client' : 'internal';
}

function master(id: string, kind: 'internal' | 'client'): Master {
  const m = library().byId.get(id);
  if (!m) throw new AppError('not_found');
  if (kind === 'client' ? !m.kit : m.kit)
    throw new AppError(
      'forbidden',
      kind === 'client'
        ? 'DigiSol templates are not available in client workspaces'
        : 'Ad Studio templates belong to client workspaces',
    );
  return m;
}

// ── Library ──────────────────────────────────────────────────────────────────────────────────────────────────────
export async function meta(ctx: AppContext, a: Actor) {
  const kind = await withTenant(ctx.db, a.tenantId, (tx) => workspaceKind(tx, a));
  const L = library();
  const visible = filterMasters(L.masters, L.meta, kind, {});
  const used = (pick: (m: Master) => string) => new Set(visible.map(pick));
  const units = used((m) => m.unit);
  const acts = used((m) => m.act);
  const fams = new Set(visible.flatMap((m) => m.formats.map((f) => L.meta.fm[f]!.fam)));
  return {
    kind,
    total: visible.length,
    units: L.meta.units.filter(([k]) => units.has(k)).map(([id, name]) => ({ id, name })),
    activities: L.meta.acts.filter(([k]) => acts.has(k)).map(([id, name]) => ({ id, name })),
    families: L.meta.fams.filter(([k]) => fams.has(k)).map(([id, name]) => ({ id, name })),
    offers: [...used((m) => m.oname)].filter(Boolean).sort(),
    funnels: [...used((m) => m.funnel)].sort(),
    formats: Object.values(L.meta.fm).map((f) => ({
      id: f.id,
      family: f.fam,
      W: f.W,
      H: f.H,
      frames: f.frames.length,
      label: (f.label as string | undefined) ?? f.id,
    })),
    presets: PRESETS,
    kits: L.meta.kits
      .filter((k) => k.flights.some(([, , ids]) => ids.some((id) => visible.some((m) => m.id === id))))
      .map((k) => ({
        id: k.id,
        name: k.name,
        unit: k.unit,
        offer: k.offer,
        goal: k.goal,
        weeks: k.weeks,
        budget: k.budget,
        kpis: k.kpis,
        flights: k.flights.map(([when, stage, ids]) => ({ when, stage, templates: ids })),
      })),
    stats: L.meta.stats,
  };
}

export async function listTemplates(
  ctx: AppContext,
  a: Actor,
  f: LibraryFilter & { limit: number; offset: number },
) {
  const kind = await withTenant(ctx.db, a.tenantId, (tx) => workspaceKind(tx, a));
  const L = library();
  const all = filterMasters(L.masters, L.meta, kind, f);
  return { total: all.length, items: all.slice(f.offset, f.offset + f.limit).map((m) => summary(m, L.meta)) };
}

export async function getTemplate(ctx: AppContext, a: Actor, id: string) {
  const kind = await withTenant(ctx.db, a.tenantId, (tx) => workspaceKind(tx, a));
  const m = master(id, kind);
  const L = library();
  return {
    ...summary(m, L.meta),
    master: m,
    formats: m.formats.map((x) => L.meta.fm[x]!),
    activityName: new Map(L.meta.acts).get(m.act) ?? m.act,
    unitName: m.unit_name,
  };
}

// ── Designs ──────────────────────────────────────────────────────────────────────────────────────────────────────
async function findDesign(tx: TenantTx, a: Actor, id: string) {
  const d = await tx.design.findFirst({ where: { id, workspaceId: a.workspaceId, deletedAt: null } });
  if (!d) throw new AppError('not_found');
  return d;
}

function designOut(d: Awaited<ReturnType<typeof findDesign>>) {
  return {
    id: d.id,
    name: d.name,
    templateCode: d.templateCode,
    format: d.formatId,
    document: d.document as unknown as DesignDocument,
    version: d.version,
    status: d.status,
    campaign: d.campaign,
    brandCheck: d.brandCheck as unknown[],
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

function checkDocument(doc: DesignDocument, m: Master) {
  const problems = validateAgainst(doc, m);
  if (problems.length)
    throw new AppError(
      'validation_failed',
      'design does not fit its template',
      Object.fromEntries(problems.map((p) => [p.field, p.message])),
    );
}

async function checkPhotos(tx: TenantTx, a: Actor, doc: DesignDocument) {
  const ids = Object.values(doc.photos);
  if (!ids.length) return;
  const rows = await tx.mediaAsset.findMany({
    where: { id: { in: ids }, workspaceId: a.workspaceId, kind: 'image' },
  });
  if (rows.length !== new Set(ids).size)
    throw new AppError('validation_failed', 'unknown photo', { photos: 'unknown' });
}

export async function listDesigns(
  ctx: AppContext,
  a: Actor,
  q: { q?: string | undefined; status?: string | undefined; limit: number },
) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const rows = await tx.design.findMany({
      where: {
        workspaceId: a.workspaceId,
        deletedAt: null,
        ...(q.status ? { status: q.status } : {}),
        ...(q.q
          ? {
              OR: [
                { name: { contains: q.q, mode: 'insensitive' } },
                { templateCode: { contains: q.q, mode: 'insensitive' } },
                { campaign: { contains: q.q, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      orderBy: { updatedAt: 'desc' },
      take: q.limit,
    });
    return rows.map(designOut);
  });
}

export async function createDesign(
  ctx: AppContext,
  a: Actor,
  p: {
    templateCode: string;
    name?: string | undefined;
    format?: string | undefined;
    lang?: Lang | undefined;
    variant?: DesignDocument['variant'] | undefined;
    ab?: string | null | undefined;
    campaign?: string | undefined;
  },
) {
  const d = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const m = master(p.templateCode, await workspaceKind(tx, a));
    const doc = newDocument(m, library().meta, {
      ...(p.format ? { format: p.format } : {}),
      ...(p.lang ? { lang: p.lang } : {}),
      ...(p.variant ? { variant: p.variant } : {}),
      ab: p.ab ?? null,
    });
    checkDocument(doc, m);
    const row = await tx.design.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: a.workspaceId,
        name: p.name?.trim() || `${m.name} · ${doc.format}`,
        formatId: doc.format,
        templateCode: m.id,
        document: doc as object,
        campaign: p.campaign ?? null,
        createdBy: a.userId,
      },
    });
    await tx.designVersion.create({
      data: {
        tenantId: a.tenantId,
        designId: row.id,
        version: 1,
        document: doc as object,
        createdBy: a.userId,
      },
    });
    return row;
  });
  return designOut(d);
}

export async function getDesign(ctx: AppContext, a: Actor, id: string) {
  return withTenant(ctx.db, a.tenantId, async (tx) => designOut(await findDesign(tx, a, id)));
}

/**
 * Autosave. The client sends the version it edited; a different stored version means someone else saved in between
 * (conflict, nothing is overwritten). Each save keeps a version (the last 50) for history and restore.
 */
export async function saveDesign(
  ctx: AppContext,
  a: Actor,
  id: string,
  p: {
    version: number;
    document?: DesignDocument | undefined;
    name?: string | undefined;
    campaign?: string | null | undefined;
  },
) {
  const d = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const cur = await findDesign(tx, a, id);
    if (cur.version !== p.version) throw new AppError('conflict', 'design changed elsewhere');
    let doc = cur.document as unknown as DesignDocument;
    if (p.document) {
      const kind = await workspaceKind(tx, a);
      const m = master(p.document.template, kind);
      if (p.document.template !== cur.templateCode)
        throw new AppError('validation_failed', 'template cannot change', { template: 'locked' });
      checkDocument(p.document, m);
      await checkPhotos(tx, a, p.document);
      doc = p.document;
    }
    const next = cur.version + 1;
    const n = await tx.design.updateMany({
      where: { id, version: cur.version },
      data: {
        version: next,
        document: doc as object,
        formatId: doc.format,
        status: cur.status === 'exported' && p.document ? 'draft' : cur.status,
        ...(p.name !== undefined ? { name: p.name } : {}),
        ...(p.campaign !== undefined ? { campaign: p.campaign } : {}),
      },
    });
    if (!n.count) throw new AppError('conflict', 'design changed elsewhere');
    if (p.document) {
      await tx.designVersion.create({
        data: {
          tenantId: a.tenantId,
          designId: id,
          version: next,
          document: doc as object,
          createdBy: a.userId,
        },
      });
      await tx.designVersion.deleteMany({ where: { designId: id, version: { lte: next - KEEP_VERSIONS } } });
    }
    return findDesign(tx, a, id);
  });
  return designOut(d);
}

export async function designVersions(ctx: AppContext, a: Actor, id: string) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    await findDesign(tx, a, id);
    const rows = await tx.designVersion.findMany({
      where: { designId: id },
      orderBy: { version: 'desc' },
      take: KEEP_VERSIONS,
      select: { version: true, createdAt: true, createdBy: true },
    });
    return rows;
  });
}

export async function restoreVersion(ctx: AppContext, a: Actor, id: string, version: number) {
  const v = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const d = await findDesign(tx, a, id);
    const old = await tx.designVersion.findFirst({ where: { designId: id, version } });
    if (!old) throw new AppError('not_found');
    return { current: d.version, document: DesignDocument.parse(old.document) };
  });
  return saveDesign(ctx, a, id, { version: v.current, document: v.document });
}

export async function duplicateDesign(ctx: AppContext, a: Actor, id: string) {
  const d = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const src = await findDesign(tx, a, id);
    const row = await tx.design.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: a.workspaceId,
        name: `${src.name} (copy)`,
        formatId: src.formatId,
        templateCode: src.templateCode,
        document: src.document as object,
        campaign: src.campaign,
        createdBy: a.userId,
      },
    });
    await tx.designVersion.create({
      data: {
        tenantId: a.tenantId,
        designId: row.id,
        version: 1,
        document: src.document as object,
        createdBy: a.userId,
      },
    });
    return row;
  });
  return designOut(d);
}

export async function deleteDesign(ctx: AppContext, a: Actor, id: string) {
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    await findDesign(tx, a, id);
    await tx.design.update({ where: { id }, data: { deletedAt: ctx.now() } });
  });
}

// ── Brand Check (data part; the render part runs in the editor and in the export worker) ─────────────────────────
async function photoFacts(tx: TenantTx, a: Actor, ids: string[]): Promise<Map<string, PhotoFacts>> {
  if (!ids.length) return new Map();
  const rows = await tx.mediaAsset.findMany({ where: { id: { in: ids }, workspaceId: a.workspaceId } });
  return new Map(
    rows.map((r) => {
      const consent = (r.rights as { consent?: unknown } | null)?.consent;
      return [
        r.id,
        {
          id: r.id,
          isPlaceholder: r.isPlaceholder,
          aiGenerated: r.aiGenerated,
          scanStatus: r.scanStatus,
          consent: typeof consent === 'boolean' ? consent : null,
          rightsExpireAt: r.rightsExpireAt,
          deleted: !!r.deletedAt,
        },
      ];
    }),
  );
}

export async function brandCheck(ctx: AppContext, a: Actor, id: string, langs?: Lang[]) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const d = await findDesign(tx, a, id);
    const doc = DesignDocument.parse(d.document);
    const m = master(doc.template, await workspaceKind(tx, a));
    const kit = await tx.brandKit.findFirst({
      where: { workspaceId: a.workspaceId, isDefault: true, deletedAt: null },
      include: { assets: true },
    });
    const logoAsset = kit?.assets.find((x) => x.role === 'logo');
    const logo = logoAsset
      ? await tx.mediaAsset.findFirst({
          where: { id: logoAsset.mediaAssetId, scanStatus: 'clean', deletedAt: null },
        })
      : null;
    const facts = await photoFacts(tx, a, Object.values(doc.photos));
    const byLang = (langs?.length ? langs : [doc.lang]).map((lang) => {
      const ld = { ...doc, lang };
      return {
        lang,
        checks: dataChecks(applyDocument(m, ld), ld, {
          photos: facts,
          bannedWords: kit?.bannedWords ?? [],
          now: ctx.now(),
          clientLogo: !!logo,
        }),
      };
    });
    const checks = byLang[0]!.checks;
    await tx.design.update({ where: { id }, data: { brandCheck: checks as object } });
    return {
      checks,
      byLang,
      blocked: byLang.some((x) => blocked(x.checks)),
      logoUrl: logo ? await ctx.storage.presignGet(logo.storageKey, { expiresS: 3600 }) : null,
    };
  });
}

// ── Export & Resize ──────────────────────────────────────────────────────────────────────────────────────────────
export async function startExport(ctx: AppContext, a: Actor, id: string, req: ExportRequest) {
  await ctx.limiter.hit('studio:job', a.userId);
  const d = await withTenant(ctx.db, a.tenantId, (tx) => findDesign(tx, a, id));
  const doc = DesignDocument.parse(d.document);
  const kind = await withTenant(ctx.db, a.tenantId, (tx) => workspaceKind(tx, a));
  const m = master(doc.template, kind);
  const badFormat = req.formats.filter((f) => !m.formats.includes(f));
  const badLang = req.langs.filter((l) => !m.langs.includes(l));
  if (badFormat.length || badLang.length)
    throw new AppError('validation_failed', 'not in this template', {
      ...(badFormat.length ? { formats: badFormat.join(',') } : {}),
      ...(badLang.length ? { langs: badLang.join(',') } : {}),
    });
  const bc = await brandCheck(ctx, a, id, req.langs);
  if (bc.blocked)
    return {
      status: 'blocked' as const,
      jobId: null,
      checks: bc.byLang.flatMap((x) => x.checks.filter((c) => c.blocks).map((c) => ({ ...c, lang: x.lang }))),
    };
  const job = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.renderJob.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: a.workspaceId,
        designId: id,
        kind: 'design',
        request: req as object,
        createdBy: a.userId,
      },
    }),
  );
  await ctx.queues.render.add('render', { tenantId: a.tenantId, renderJobId: job.id }, { jobId: job.id });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'design.export',
    entityType: 'design',
    entityId: id,
    ...a.meta,
    data: { formats: req.formats, langs: req.langs, presets: req.presets, pack: req.pack },
  });
  return { status: 'queued' as const, jobId: job.id, checks: [] };
}

type Output = {
  assetId: string;
  name: string;
  bytes: number;
  ext: string;
  preset: string | null;
  format: string;
  lang: string;
  frame?: number | null;
  warning: string | null;
};

export async function getRender(ctx: AppContext, a: Actor, id: string) {
  const j = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.renderJob.findFirst({ where: { id, workspaceId: a.workspaceId } }),
  );
  if (!j) throw new AppError('not_found');
  const outputs = await Promise.all(
    ((j.outputs ?? []) as Output[]).map(async (o) => {
      const m = await getMedia(ctx, a, o.assetId).catch(() => null);
      return {
        ...o,
        url: m?.url ?? null,
        downloadUrl: m?.downloadUrl ?? null,
        thumbUrl: m?.thumbUrl ?? null,
      };
    }),
  );
  return {
    id: j.id,
    kind: j.kind,
    designId: j.designId,
    videoId: j.videoId,
    status: j.status,
    progress: j.progress,
    checks: j.checks as unknown[],
    error: (j.error as { code: string; message: string } | null) ?? null,
    outputs,
    request: j.request as Record<string, unknown>,
    createdAt: j.createdAt,
    finishedAt: j.finishedAt,
  };
}

export async function listRenders(
  ctx: AppContext,
  a: Actor,
  q: {
    designId?: string | undefined;
    videoId?: string | undefined;
    kind?: string | undefined;
    limit: number;
  },
) {
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.renderJob.findMany({
      where: {
        workspaceId: a.workspaceId,
        ...(q.designId ? { designId: q.designId } : {}),
        ...(q.videoId ? { videoId: q.videoId } : {}),
        ...(q.kind ? { kind: q.kind } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: q.limit,
    }),
  );
  return rows.map((j) => ({
    id: j.id,
    kind: j.kind,
    designId: j.designId,
    videoId: j.videoId,
    status: j.status,
    progress: j.progress,
    outputs: ((j.outputs ?? []) as Output[]).length,
    createdAt: j.createdAt,
    finishedAt: j.finishedAt,
  }));
}

// ── Campaign kits ────────────────────────────────────────────────────────────────────────────────────────────────
export async function useKit(ctx: AppContext, a: Actor, kitId: string, campaign: string, lang: Lang) {
  await ctx.limiter.hit('studio:job', a.userId);
  const kit = library().meta.kits.find((k) => k.id === kitId);
  if (!kit) throw new AppError('not_found');
  const kind = await withTenant(ctx.db, a.tenantId, (tx) => workspaceKind(tx, a));
  const ids = [...new Set(kit.flights.flatMap(([, , t]) => t))].filter((id) => {
    const m = library().byId.get(id);
    return m && (kind === 'client' ? m.kit : !m.kit);
  });
  if (!ids.length) throw new AppError('forbidden', 'kit not available in this workspace');
  const designs = [];
  for (const id of ids) {
    const m = library().byId.get(id)!;
    designs.push(
      await createDesign(ctx, a, {
        templateCode: id,
        campaign,
        lang: m.langs.includes(lang) ? lang : 'en',
        name: `${campaign} · ${m.name}`,
      }),
    );
  }
  return {
    campaign,
    designs: designs.map((d) => ({ id: d.id, name: d.name, templateCode: d.templateCode })),
  };
}

// ── AI Generate (images) ─────────────────────────────────────────────────────────────────────────────────────────
async function budget(ctx: AppContext, a: Actor, needXaf: number) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const w = await tx.workspace.findUniqueOrThrow({ where: { id: a.workspaceId } });
    const now = ctx.now();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const s = await tx.generationCharge.aggregate({
      where: { workspaceId: a.workspaceId, createdAt: { gte: start } },
      _sum: { costXaf: true },
    });
    return {
      budgetXaf: w.videoBudgetXaf,
      spentXaf: s._sum.costXaf ?? 0,
      ...withinBudget(s._sum.costXaf ?? 0, needXaf, w.videoBudgetXaf),
    };
  });
}

export async function estimateImages(
  ctx: AppContext,
  a: Actor,
  req: Pick<AiImageRequest, 'provider' | 'count'>,
) {
  const e = estimateAiImage(req, ctx.config.USD_XAF);
  return {
    xaf: e.xaf,
    credits: e.credits,
    provider: e.provider,
    providers: Object.values(IMAGE_PROVIDERS),
    budget: await budget(ctx, a, e.xaf),
  };
}

export async function generateImages(ctx: AppContext, a: Actor, req: AiImageRequest) {
  await ctx.limiter.hit('studio:job', a.userId);
  const p = IMAGE_PROVIDERS[req.provider];
  if (!p.live)
    throw new AppError('validation_failed', 'provider not available yet', { provider: 'not_live' });
  const e = estimateAiImage(req, ctx.config.USD_XAF);
  const b = await budget(ctx, a, e.xaf);
  if (!b.ok) throw new AppError('validation_failed', 'over budget', { budget: `left_${b.leftXaf}` });
  const job = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.renderJob.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: a.workspaceId,
        kind: 'ai_image',
        request: req as object,
        createdBy: a.userId,
      },
    }),
  );
  await ctx.queues.render.add('render', { tenantId: a.tenantId, renderJobId: job.id }, { jobId: job.id });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'ai.image',
    entityType: 'render_job',
    entityId: job.id,
    ...a.meta,
    data: { provider: req.provider, count: req.count, xaf: e.xaf },
  });
  return { jobId: job.id, xaf: e.xaf, credits: e.credits };
}
