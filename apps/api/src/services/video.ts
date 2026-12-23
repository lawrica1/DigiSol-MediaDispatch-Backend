/**
 * Video Studio (3.3): a short video starts from an approved template and its StoryBrand copy (no AI needed),
 * then scenes can be swapped for AI scenes where footage helps. Every scene, voice and render is priced first and
 * checked against the workspace's monthly budget; Brand & Compliance Check blocks the render when it fails.
 */
import { AppError } from '@md/core';
import { withTenant, type TenantTx } from '@md/db';
import { library, type PhotoFacts } from '@md/creative-library';
import {
  Brief,
  estimate,
  SCENE_PROVIDERS,
  Script,
  storyboard,
  type VideoRequest,
  VideoSettings,
  VOICE_PROVIDERS,
  videoChecks,
  withinBudget,
} from '@md/studio/plan';
import type { AppContext } from '../context.js';
import { audit } from './audit.js';
import type { Actor } from './channels.js';

async function find(tx: TenantTx, a: Actor, id: string) {
  const v = await tx.videoProject.findFirst({ where: { id, workspaceId: a.workspaceId, deletedAt: null } });
  if (!v) throw new AppError('not_found');
  return v;
}

function master(code: string, type: string) {
  const m = library().byId.get(code);
  if (!m) throw new AppError('not_found');
  if (type === 'client' ? !m.kit : m.kit)
    throw new AppError('forbidden', 'template not available in this workspace');
  return m;
}

async function context(ctx: AppContext, tx: TenantTx, a: Actor, v: Awaited<ReturnType<typeof find>>) {
  const brief = Brief.parse(v.brief);
  const script = Script.parse(v.script);
  const settings = VideoSettings.parse(v.settings);
  const ws = await tx.workspace.findUniqueOrThrow({ where: { id: a.workspaceId } });
  const m = master(brief.templateCode, ws.type);
  const kit = await tx.brandKit.findFirst({
    where: { workspaceId: a.workspaceId, isDefault: true, deletedAt: null },
  });
  const ids = Object.values(settings.photos);
  const rows = ids.length
    ? await tx.mediaAsset.findMany({ where: { id: { in: ids }, workspaceId: a.workspaceId } })
    : [];
  const photos = new Map<string, PhotoFacts>(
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
  const now = ctx.now();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const s = await tx.generationCharge.aggregate({
    where: { workspaceId: a.workspaceId, createdAt: { gte: start } },
    _sum: { costXaf: true },
  });
  const est = estimate(script, settings, ctx.config.USD_XAF);
  const spent = s._sum.costXaf ?? 0;
  const budget = {
    budgetXaf: ws.videoBudgetXaf,
    spentXaf: spent,
    ...withinBudget(spent, est.total.xaf, ws.videoBudgetXaf),
  };
  const checks = script.scenes.length
    ? videoChecks({
        master: m,
        brief,
        script,
        settings,
        photos,
        bannedWords: kit?.bannedWords ?? [],
        now,
        credentials: true,
        budget,
      })
    : [];
  return { brief, script, settings, master: m, estimate: est, budget, checks };
}

async function out(ctx: AppContext, tx: TenantTx, a: Actor, v: Awaited<ReturnType<typeof find>>) {
  const c = await context(ctx, tx, a, v);
  const scenes = await Promise.all(
    c.script.scenes.map(async (s) => ({
      ...s,
      clipUrl: s.clipKey ? await ctx.storage.presignGet(s.clipKey, { expiresS: 3600 }) : null,
    })),
  );
  return {
    id: v.id,
    name: v.name,
    status: v.status,
    brief: c.brief,
    script: { scenes },
    settings: c.settings,
    templateName: c.master.name,
    langs: c.master.langs,
    estimate: c.estimate,
    budget: c.budget,
    checks: c.checks,
    blocked: c.checks.some((x) => x.blocks),
    spentXaf: v.spentXaf,
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
  };
}
export type VideoOut = Awaited<ReturnType<typeof out>>;

export async function listVideos(ctx: AppContext, a: Actor) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const rows = await tx.videoProject.findMany({
      where: { workspaceId: a.workspaceId, deletedAt: null },
      orderBy: { updatedAt: 'desc' },
      take: 100,
    });
    return rows.map((v) => {
      const b = Brief.safeParse(v.brief);
      const sc = Script.safeParse(v.script);
      return {
        id: v.id,
        name: v.name,
        status: v.status,
        templateCode: b.success ? b.data.templateCode : null,
        aspect: b.success ? b.data.aspect : null,
        seconds: sc.success ? sc.data.scenes.reduce((n, s) => n + s.seconds, 0) : 0,
        spentXaf: v.spentXaf,
        updatedAt: v.updatedAt,
      };
    });
  });
}

export async function createVideo(
  ctx: AppContext,
  a: Actor,
  p: { name: string; brief: Brief; settings?: Partial<VideoSettings> | undefined },
) {
  const v = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const ws = await tx.workspace.findUniqueOrThrow({ where: { id: a.workspaceId } });
    const m = master(p.brief.templateCode, ws.type);
    if (!m.langs.includes(p.brief.lang))
      throw new AppError('validation_failed', 'language not approved for this template', {
        lang: 'not_approved',
      });
    const settings = VideoSettings.parse({ variant: m.kit ? 'kit-light' : 'light', ...(p.settings ?? {}) });
    const row = await tx.videoProject.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: a.workspaceId,
        name: p.name,
        brief: p.brief as object,
        script: storyboard(m, p.brief) as object,
        settings: settings as object,
        createdBy: a.userId,
      },
    });
    return out(ctx, tx, a, row);
  });
  return v;
}

export async function getVideo(ctx: AppContext, a: Actor, id: string) {
  return withTenant(ctx.db, a.tenantId, async (tx) => out(ctx, tx, a, await find(tx, a, id)));
}

export async function updateVideo(
  ctx: AppContext,
  a: Actor,
  id: string,
  p: {
    name?: string | undefined;
    script?: Script | undefined;
    settings?: VideoSettings | undefined;
    restoryboard?: boolean | undefined;
    brief?: Brief | undefined;
  },
) {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const v = await find(tx, a, id);
    if (v.status === 'generating' || v.status === 'rendering')
      throw new AppError('conflict', 'wait until the current job finishes');
    const brief = p.brief ?? Brief.parse(v.brief);
    if (p.brief && p.brief.templateCode !== Brief.parse(v.brief).templateCode)
      throw new AppError('validation_failed', 'template cannot change', { templateCode: 'locked' });
    const ws = await tx.workspace.findUniqueOrThrow({ where: { id: a.workspaceId } });
    const m = master(brief.templateCode, ws.type);
    let script = p.script;
    if (p.restoryboard) script = storyboard(m, brief);
    if (script) {
      // Clips belong to the scene they were made for; a changed scene keeps its old clip only if nothing changed.
      const old = new Map(Script.parse(v.script).scenes.map((s) => [s.id, s]));
      script = {
        scenes: script.scenes.map((s) => ({
          ...s,
          clipKey: old.get(s.id)?.clipKey ?? null,
          clipFor: old.get(s.id)?.clipFor ?? null,
        })),
      };
    }
    if (p.settings) {
      const ids = Object.values(p.settings.photos);
      if (
        ids.length &&
        (await tx.mediaAsset.count({
          where: { id: { in: ids }, workspaceId: a.workspaceId, kind: 'image' },
        })) !== new Set(ids).size
      )
        throw new AppError('validation_failed', 'unknown photo', { photos: 'unknown' });
    }
    await tx.videoProject.update({
      where: { id },
      data: {
        ...(p.name !== undefined ? { name: p.name } : {}),
        ...(p.brief ? { brief: p.brief as object } : {}),
        ...(script ? { script: script as object } : {}),
        ...(p.settings ? { settings: p.settings as object } : {}),
        status: 'draft',
      },
    });
    return out(ctx, tx, a, await find(tx, a, id));
  });
}

export async function deleteVideo(ctx: AppContext, a: Actor, id: string) {
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    await find(tx, a, id);
    await tx.videoProject.update({ where: { id }, data: { deletedAt: ctx.now() } });
  });
}

/** Starts scene previews or the final render. Blocking checks stop it here, before anything is charged. */
export async function startVideoJob(ctx: AppContext, a: Actor, id: string, req: VideoRequest) {
  await ctx.limiter.hit('studio:job', a.userId);
  const r = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const v = await find(tx, a, id);
    if (v.status === 'generating' || v.status === 'rendering')
      throw new AppError('conflict', 'a job is already running');
    const c = await context(ctx, tx, a, v);
    const gate =
      req.mode === 'scenes'
        ? c.checks.filter((x) => ['budget', 'provider', 'lexicon', 'duration'].includes(x.rule))
        : c.checks;
    const notLive = c.script.scenes.filter((s) => !SCENE_PROVIDERS[s.provider].live);
    if (notLive.length || !VOICE_PROVIDERS[c.settings.voice].live)
      return { status: 'blocked' as const, jobId: null, checks: c.checks.filter((x) => x.blocks) };
    if (gate.some((x) => x.blocks))
      return { status: 'blocked' as const, jobId: null, checks: gate.filter((x) => x.blocks) };
    const job = await tx.renderJob.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: a.workspaceId,
        videoId: id,
        kind: 'video',
        request: req as object,
        createdBy: a.userId,
      },
    });
    await tx.videoProject.update({
      where: { id },
      data: { status: req.mode === 'scenes' ? 'generating' : 'rendering' },
    });
    return { status: 'queued' as const, jobId: job.id, checks: [], xaf: c.estimate.total.xaf };
  });
  if (r.jobId) {
    await ctx.queues.render.add('render', { tenantId: a.tenantId, renderJobId: r.jobId }, { jobId: r.jobId });
    await audit(ctx.sysDb, ctx.log, {
      tenantId: a.tenantId,
      workspaceId: a.workspaceId,
      actorId: a.userId,
      actorType: 'user',
      action: `video.${req.mode}`,
      entityType: 'video_project',
      entityId: id,
      ...a.meta,
      data: { estimateXaf: 'xaf' in r ? r.xaf : 0 },
    });
  }
  return r;
}

export function providers() {
  return { scenes: Object.values(SCENE_PROVIDERS), voices: Object.values(VOICE_PROVIDERS) };
}
