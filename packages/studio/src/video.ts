import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  blocked,
  fileName,
  library,
  renderChecks,
  toSrt,
  type AuditResult,
  type Check,
  type FrameArgs,
} from '@md/creative-library';
import { withTenant } from '@md/db';
import { run } from '@md/media';
import { emit } from '@md/publishing';
import { campaignFolder, imageDataUrl, photoFacts, storeGenerated } from './assets.js';
import type { StudioDeps } from './deps.js';
import { VideoRequest } from './requests.js';
import { captionFontsDir } from './fonts.js';
import { cost, SCENE_PROVIDERS, VOICE_PROVIDERS, withinBudget } from './pricing.js';
import {
  Brief,
  captionCues,
  estimate,
  type Scene,
  sceneDocument,
  sceneHash,
  Script,
  VideoSettings,
  videoChecks,
} from './storyboard.js';
import { encodePreset, finishMaster, fpath, joinClips, stillToClip, withTmp } from './video-tools.js';
import { speak, voiceTrack } from './voice.js';

const SIZE: Record<string, [number, number]> = {
  '9:16': [1080, 1920],
  '16:9': [1920, 1080],
  '1:1': [1080, 1080],
};

export async function monthSpendXaf(
  deps: Pick<StudioDeps, 'db'>,
  tenantId: string,
  workspaceId: string,
  now: Date,
): Promise<number> {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const r = await withTenant(deps.db, tenantId, (tx) =>
    tx.generationCharge.aggregate({
      where: { workspaceId, createdAt: { gte: start } },
      _sum: { costXaf: true },
    }),
  );
  return r._sum.costXaf ?? 0;
}

export async function loadVideo(deps: Pick<StudioDeps, 'db'>, tenantId: string, id: string) {
  return withTenant(deps.db, tenantId, async (tx) => {
    const v = await tx.videoProject.findUnique({ where: { id } });
    if (!v || v.deletedAt) return null;
    const brief = Brief.parse(v.brief);
    const script = Script.parse(v.script);
    const settings = VideoSettings.parse(v.settings);
    const master = library().byId.get(brief.templateCode);
    if (!master) return null;
    const ws = await tx.workspace.findUnique({ where: { id: v.workspaceId } });
    const kit = await tx.brandKit.findFirst({
      where: { workspaceId: v.workspaceId, isDefault: true, deletedAt: null },
    });
    const photos = await photoFacts(tx, v.workspaceId, Object.values(settings.photos));
    const photoRows = await tx.mediaAsset.findMany({
      where: { id: { in: Object.values(settings.photos) }, workspaceId: v.workspaceId },
    });
    return {
      v,
      brief,
      script,
      settings,
      master,
      budgetXaf: ws?.videoBudgetXaf ?? 0,
      bannedWords: kit?.bannedWords ?? [],
      photos,
      photoRows,
    };
  });
}
type Loaded = NonNullable<Awaited<ReturnType<typeof loadVideo>>>;

export async function checkVideo(
  deps: StudioDeps,
  tenantId: string,
  L: Loaded,
  regenerateAll = false,
): Promise<Check[]> {
  const now = deps.now?.() ?? new Date();
  const est = estimate(L.script, L.settings, deps.usdToXaf, regenerateAll);
  const spent = await monthSpendXaf(deps, tenantId, L.v.workspaceId, now);
  return videoChecks({
    master: L.master,
    brief: L.brief,
    script: L.script,
    settings: L.settings,
    photos: L.photos,
    bannedWords: L.bannedWords,
    now,
    credentials: !!deps.credentials,
    budget: withinBudget(spent, est.total.xaf, L.budgetXaf),
  });
}

async function sceneArgs(deps: StudioDeps, L: Loaded, s: Scene): Promise<FrameArgs> {
  const { rendered, format, frame } = sceneDocument(L.master, L.brief, L.settings, s);
  const photos: Record<string, string> = {};
  for (const [slot, id] of Object.entries(L.settings.photos)) {
    const row = L.photoRows.find((r) => r.id === id);
    if (row && row.scanStatus === 'clean' && !row.deletedAt && !row.isPlaceholder)
      photos[slot] = await imageDataUrl(deps, row.storageKey, 2000);
  }
  return {
    master: rendered,
    format: library().meta.fm[format]!,
    frame,
    lang: L.brief.lang,
    variant: L.settings.variant,
    photos,
    logoUrl: null,
    overlay: null,
    audit: true,
  };
}

/** A sandbox "AI" clip: moving gradient with the prompt and a visible AI label (never passes as real footage). */
async function sandboxClip(out: string, s: Scene, W: number, H: number, dir: string): Promise<void> {
  const txt = join(dir, `${s.id}.txt`);
  await writeFile(txt, `AI SCENE · SANDBOX\n${s.visual.slice(0, 90)}`);
  const font = join(captionFontsDir(), 'plex-0.woff2');
  const size = Math.round(Math.min(W, H) * 0.04);
  await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `gradients=s=${W}x${H}:c0=0x3d3d7b:c1=0x32a2db:c2=0x70c7e9:speed=0.02:d=${s.seconds.toFixed(2)}:r=25`,
      '-vf',
      `drawtext=fontfile='${fpath(font)}':textfile='${fpath(txt)}':fontcolor=white:fontsize=${size}:line_spacing=${Math.round(size / 3)}:box=1:boxcolor=0x20262e@0.6:boxborderw=${Math.round(size / 2)}:x=(w-text_w)/2:y=h*0.12,format=yuv420p`,
      '-t',
      s.seconds.toFixed(2),
      '-c:v',
      'libx264',
      '-crf',
      '16',
      '-pix_fmt',
      'yuv420p',
      out,
    ],
    { timeoutMs: 600_000 },
  );
}

async function setVideoJob(
  deps: StudioDeps,
  tenantId: string,
  jobId: string,
  ws: string,
  data: Record<string, unknown>,
) {
  await withTenant(deps.db, tenantId, (tx) =>
    tx.renderJob.update({ where: { id: jobId }, data: data as never }),
  );
  await emit(deps.redis, tenantId, {
    type: 'render.updated',
    workspaceId: ws,
    id: jobId,
    status: (data.status as string) ?? 'running',
  });
}

/**
 * Video Studio jobs (queue md-render, kind "video"):
 * - scenes: generates preview clips for the scenes that changed (template scene cards are rendered and audited like
 *   designs; AI scenes are charged to the budget ledger first);
 * - render: assembles scenes, voice-over, music and captions into a master, then exports the presets to the Media
 *   Library with an SRT file. Every video is signed with Content Credentials (C2PA): "composite with AI" when it
 *   has AI scenes, "digital creation" otherwise (Video Studio rule).
 */
export async function runVideoJob(deps: StudioDeps, tenantId: string, jobId: string): Promise<string> {
  const now = deps.now?.() ?? new Date();
  const job = await withTenant(deps.db, tenantId, (tx) => tx.renderJob.findUnique({ where: { id: jobId } }));
  if (!job || job.kind !== 'video' || !job.videoId || (job.status !== 'queued' && job.status !== 'running'))
    return 'skipped';
  const ws = job.workspaceId;
  const req = VideoRequest.parse(job.request);
  const L = await loadVideo(deps, tenantId, job.videoId);
  if (!L) {
    await setVideoJob(deps, tenantId, jobId, ws, {
      status: 'failed',
      error: { code: 'not_found', message: 'video project not found' },
      finishedAt: now,
    });
    return 'failed';
  }
  const checks = await checkVideo(deps, tenantId, L);
  // Scene previews may run while copy fields are still being filled; budget, provider and lexicon rules still apply.
  const gate =
    req.mode === 'scenes'
      ? checks.filter((c) => ['budget', 'provider', 'lexicon', 'ai_label', 'duration'].includes(c.rule))
      : checks;
  if (blocked(gate)) {
    await setVideoJob(deps, tenantId, jobId, ws, {
      status: 'blocked',
      checks,
      progress: 100,
      finishedAt: now,
    });
    await withTenant(deps.db, tenantId, (tx) =>
      tx.videoProject.update({ where: { id: L.v.id }, data: { checks: checks as never } }),
    );
    return 'blocked';
  }
  await setVideoJob(deps, tenantId, jobId, ws, { status: 'running', progress: 3, checks });
  await withTenant(deps.db, tenantId, (tx) =>
    tx.videoProject.update({
      where: { id: L.v.id },
      data: { status: req.mode === 'scenes' ? 'generating' : 'rendering' },
    }),
  );
  const [W, H] = SIZE[L.brief.aspect]!;
  const fade = L.settings.transition === 'fade' ? 0.4 : 0;
  const renderer = await deps.renderer();
  const scenes = L.script.scenes.map((s) => ({ ...s }));
  const audits: AuditResult[] = [];

  try {
    const result = await withTmp(async (dir) => {
      // 1. Scene clips (reuse a clip when nothing that affects it changed).
      const wanted = req.mode === 'scenes' && req.sceneIds?.length ? new Set(req.sceneIds) : null;
      for (const [i, s] of scenes.entries()) {
        const hash = sceneHash(s, L.settings, L.brief).slice(0, 80);
        const fresh = s.clipKey && s.clipFor === hash && !wanted?.has(s.id);
        const clip = join(dir, `${s.id}.mp4`);
        if (fresh) {
          await writeFile(clip, await deps.storage.getBuffer(s.clipKey!, 400 * 1024 * 1024));
        } else {
          if (s.provider === 'template') {
            const [frame] = await renderer.png([await sceneArgs(deps, L, s)]);
            if (frame!.result.audit) audits.push(frame!.result.audit);
            const png = join(dir, `${s.id}.png`);
            await writeFile(png, frame!.png);
            await stillToClip(png, clip, s.seconds + fade, W, H);
          } else {
            const c = cost(SCENE_PROVIDERS[s.provider], s.seconds, deps.usdToXaf);
            await withTenant(deps.db, tenantId, (tx) =>
              tx.generationCharge.create({
                data: {
                  tenantId,
                  workspaceId: ws,
                  videoId: L.v.id,
                  kind: 'scene',
                  provider: s.provider,
                  units: s.seconds,
                  credits: c.credits,
                  costXaf: c.xaf,
                  createdBy: job.createdBy,
                },
              }),
            );
            await sandboxClip(clip, { ...s, seconds: s.seconds + fade }, W, H, dir);
          }
          s.clipKey = `video/${tenantId}/${ws}/${L.v.id}/${s.id}-${Date.now()}.mp4`;
          s.clipFor = hash;
          await deps.storage.put(s.clipKey, await readFile(clip), 'video/mp4');
        }
        await setVideoJob(deps, tenantId, jobId, ws, {
          progress: Math.round(5 + ((i + 1) / scenes.length) * (req.mode === 'scenes' ? 90 : 45)),
        });
      }
      const rc = renderChecks(audits);
      await withTenant(deps.db, tenantId, (tx) =>
        tx.videoProject.update({ where: { id: L.v.id }, data: { script: { scenes } as never } }),
      );
      if (blocked(rc)) return { status: 'blocked' as const, checks: [...checks, ...rc] };
      if (req.mode === 'scenes') return { status: 'done' as const, checks: [...checks, ...rc], outputs: [] };

      // 2. Assemble: scenes, voice, music, captions.
      const silent = join(dir, 'silent.mp4');
      const length = await joinClips(
        scenes.map((s) => ({ path: join(dir, `${s.id}.mp4`), seconds: s.seconds + fade })),
        silent,
        fade,
      );
      const voices = [];
      let at = 0;
      for (const s of scenes) {
        const clip = await speak(
          deps.tts,
          L.settings.voice,
          s.line,
          L.brief.lang,
          L.settings.voiceName,
          dir,
          `v-${s.id}`,
        );
        if (clip) voices.push({ clip, at: at + 0.15 });
        at += s.seconds;
      }
      if (voices.length && VOICE_PROVIDERS[L.settings.voice].usd > 0) {
        const c = cost(
          VOICE_PROVIDERS[L.settings.voice],
          scenes.reduce((n, s) => n + s.line.length, 0) / 1000,
          deps.usdToXaf,
        );
        await withTenant(deps.db, tenantId, (tx) =>
          tx.generationCharge.create({
            data: {
              tenantId,
              workspaceId: ws,
              videoId: L.v.id,
              kind: 'voice',
              provider: L.settings.voice,
              units: 1,
              credits: c.credits,
              costXaf: c.xaf,
              createdBy: job.createdBy,
            },
          }),
        );
      }
      const voice = await voiceTrack(voices, length, join(dir, 'voice.wav'));
      const cues = captionCues({ scenes }, fade);
      const master = await finishMaster({
        dir,
        video: silent,
        seconds: length,
        voice,
        music: L.settings.music === 'none' ? null : L.settings.music,
        cues,
        burnCaptions: L.settings.burnCaptions,
        W,
        H,
      });
      await setVideoJob(deps, tenantId, jobId, ws, { progress: 60 });

      // 3. Presets to the Media Library.
      const ai = scenes.some((s) => s.provider !== 'template');
      const folderId = await withTenant(deps.db, tenantId, (tx) =>
        campaignFolder(tx, tenantId, ws, req.campaign, job.createdBy),
      );
      const outputs = [];
      const fmt = `video-${L.brief.aspect.replace(':', 'x')}`;
      const nameFor = (preset: 'standard' | 'lite' | 'ultra', ext: string) =>
        fileName({
          campaign: req.campaign,
          templateId: L.master.id,
          act: L.master.act,
          format: fmt,
          lang: L.brief.lang,
          preset,
          ext,
        });
      const srt = Buffer.from(toSrt(cues));
      const srtName = nameFor('standard', 'srt').replace(/_standard\.srt$/, '.srt');
      outputs.push({
        assetId: await storeGenerated(deps, tenantId, ws, job.createdBy, {
          kind: 'document',
          mime: 'application/x-subrip',
          body: srt,
          key: `exports/${tenantId}/${ws}/${jobId}/${srtName}`,
          source: 'video',
          originalName: srtName,
          folderId,
        }),
        format: fmt,
        lang: L.brief.lang,
        preset: null,
        ext: 'srt',
        bytes: srt.length,
        name: srtName,
        warning: null,
      });
      for (const [k, preset] of req.presets.entries()) {
        const enc = await encodePreset(master, dir, preset, req.targetMb, 'video');
        let body = enc.buffer;
        if (deps.credentials) {
          const raw = join(dir, `out-${preset}.mp4`);
          const signed = join(dir, `out-${preset}.signed.mp4`);
          await writeFile(raw, body);
          await deps.credentials.signFile(raw, signed, {
            title: nameFor(preset, 'mp4'),
            source: ai ? 'composite' : 'digital',
            softwareAgent: 'DigiSol MediaDispatch Video Studio',
          });
          body = await readFile(signed);
        }
        const name = nameFor(preset, 'mp4');
        const thumb = await run(
          'ffmpeg',
          [
            '-v',
            'error',
            '-ss',
            '1',
            '-i',
            master,
            '-frames:v',
            '1',
            '-vf',
            'scale=480:-2',
            '-f',
            'image2pipe',
            '-vcodec',
            'mjpeg',
            '-',
          ],
          { timeoutMs: 60_000 },
        ).catch(() => null);
        const thumbKey = thumb ? `thumbs/${tenantId}/${ws}/${jobId}-${preset}.jpg` : null;
        if (thumb && thumbKey) await deps.storage.put(thumbKey, thumb.stdout, 'image/jpeg');
        const assetId = await storeGenerated(deps, tenantId, ws, job.createdBy, {
          kind: 'video',
          mime: 'video/mp4',
          body,
          key: `exports/${tenantId}/${ws}/${jobId}/${name}`,
          width: enc.width,
          height: enc.height,
          durationMs: enc.durationMs,
          source: 'video',
          aiGenerated: ai,
          c2pa: !!deps.credentials,
          altText: `${L.master.name}: ${scenes
            .map((s) => s.caption)
            .join(' ')
            .slice(0, 300)}`,
          originalName: name,
          folderId,
          thumbKey,
          rights: {
            consent: true,
            source: 'video',
            note: ai ? 'Contains AI-generated scenes (labelled, C2PA)' : 'Made from approved templates',
          },
        });
        outputs.push({
          assetId,
          format: fmt,
          lang: L.brief.lang,
          preset,
          ext: 'mp4',
          bytes: body.length,
          name,
          warning: enc.warning,
        });
        await setVideoJob(deps, tenantId, jobId, ws, {
          progress: 60 + Math.round(((k + 1) / req.presets.length) * 38),
        });
      }
      return { status: 'done' as const, checks: [...checks, ...rc], outputs };
    });
    const spent = await monthSpendXaf(deps, tenantId, ws, now);
    await withTenant(deps.db, tenantId, (tx) =>
      tx.videoProject.update({
        where: { id: L.v.id },
        data: {
          status: result.status === 'done' ? (req.mode === 'render' ? 'done' : 'ready') : 'draft',
          checks: result.checks as never,
          spentXaf: spent,
        },
      }),
    );
    await setVideoJob(deps, tenantId, jobId, ws, {
      status: result.status,
      checks: result.checks,
      outputs: 'outputs' in result ? result.outputs : [],
      progress: 100,
      finishedAt: new Date(),
    });
    await emit(deps.redis, tenantId, {
      type: 'video.updated',
      workspaceId: ws,
      id: L.v.id,
      status: result.status,
    });
    return result.status;
  } catch (e) {
    await withTenant(deps.db, tenantId, (tx) =>
      tx.videoProject.update({
        where: { id: L.v.id },
        data: { status: 'draft', script: { scenes } as never },
      }),
    );
    throw e;
  }
}
