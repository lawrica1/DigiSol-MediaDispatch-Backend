import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import {
  applyDocument,
  blocked,
  dataChecks,
  DesignDocument,
  estimate,
  fileName,
  library,
  overlaySvg,
  PDF,
  renderChecks,
  templateCues,
  toSrt,
  type AuditResult,
  type Check,
  type FrameArgs,
  type Lang,
  type Master,
  type Preset,
} from '@md/creative-library';
import { withTenant } from '@md/db';
import { encodeToBudget } from '@md/media';
import { emit } from '@md/publishing';
import type { StudioDeps } from './deps.js';
import { ExportRequest } from './requests.js';
import { campaignFolder, imageDataUrl, pngDataUrl, photoFacts, storeGenerated } from './assets.js';
import { encodePreset, finishMaster, joinClips, stillToClip, withTmp } from './video-tools.js';

export interface ExportOutput {
  assetId: string;
  format: string;
  lang: string;
  preset: Preset | null;
  frame: number | null;
  ext: string;
  bytes: number;
  name: string;
  warning: string | null;
}

/** Everything about a design that an export or a Brand Check run needs, read in one transaction. */
export async function loadDesignContext(
  deps: Pick<StudioDeps, 'db' | 'now'>,
  tenantId: string,
  designId: string,
) {
  return withTenant(deps.db, tenantId, async (tx) => {
    const design = await tx.design.findUnique({ where: { id: designId } });
    if (!design || design.deletedAt) return null;
    const doc = DesignDocument.parse(design.document);
    const master = library().byId.get(doc.template);
    if (!master) return null;
    const kit = await tx.brandKit.findFirst({
      where: { workspaceId: design.workspaceId, isDefault: true, deletedAt: null },
      include: { assets: true },
    });
    const logoAssetId = kit?.assets.find((a) => a.role === 'logo')?.mediaAssetId ?? null;
    const logo = logoAssetId
      ? await tx.mediaAsset.findFirst({ where: { id: logoAssetId, scanStatus: 'clean', deletedAt: null } })
      : null;
    const facts = await photoFacts(tx, design.workspaceId, Object.values(doc.photos));
    const photoRows = await tx.mediaAsset.findMany({
      where: { id: { in: Object.values(doc.photos) }, workspaceId: design.workspaceId },
    });
    return { design, doc, master, bannedWords: kit?.bannedWords ?? [], logo, facts, photoRows };
  });
}

export type DesignContext = NonNullable<Awaited<ReturnType<typeof loadDesignContext>>>;

export function designDataChecks(c: DesignContext, lang: Lang, now: Date): Check[] {
  const doc = { ...c.doc, lang };
  return dataChecks(applyDocument(c.master, doc), doc, {
    photos: c.facts,
    bannedWords: c.bannedWords,
    now,
    clientLogo: !!c.logo,
  });
}

async function frameArgs(
  deps: Pick<StudioDeps, 'storage'>,
  c: DesignContext,
  format: string,
  lang: Lang,
  photoPx: number,
): Promise<FrameArgs[]> {
  const fmt = library().meta.fm[format]!;
  const doc = { ...c.doc, format, lang };
  const master: Master = applyDocument(c.master, doc);
  const photos: Record<string, string> = {};
  for (const [slot, id] of Object.entries(c.doc.photos)) {
    const row = c.photoRows.find((r) => r.id === id);
    if (row && row.scanStatus === 'clean' && !row.deletedAt && !row.isPlaceholder)
      photos[slot] = await imageDataUrl(deps, row.storageKey, photoPx);
  }
  const logoUrl = c.master.kit && c.logo ? await pngDataUrl(deps, c.logo.storageKey) : null;
  return fmt.frames.map((fr, i) => ({
    master,
    format: fmt,
    frame: i,
    lang,
    variant: c.doc.variant,
    photos,
    logoUrl,
    // Doodles belong to the size they were drawn on; other sizes export without them.
    overlay:
      format === c.doc.format && c.doc.overlay[String(i)]?.length
        ? overlaySvg(c.doc.overlay[String(i)]!, fr.W ?? fmt.W, fr.H ?? fmt.H)
        : null,
    audit: true,
  }));
}

async function setJob(
  deps: StudioDeps,
  tenantId: string,
  id: string,
  workspaceId: string,
  data: Record<string, unknown>,
) {
  await withTenant(deps.db, tenantId, (tx) => tx.renderJob.update({ where: { id }, data: data as never }));
  await emit(deps.redis, tenantId, {
    type: 'render.updated',
    workspaceId,
    id,
    status: (data.status as string) ?? 'running',
  });
}

/**
 * Export & Resize for one design (worker, queue md-render). Brand Check runs first on the data and then on every
 * rendered frame (contrast, size, safe zone, Signal Arc, overflow); a single failure blocks the whole export, so
 * nothing half-checked reaches the Media Library. Each format, language and preset becomes a Media Library asset
 * in the campaign folder; the optional Low-bandwidth pack is one ZIP with the Lite and Ultra-lite files and captions.
 */
export async function runDesignExport(deps: StudioDeps, tenantId: string, jobId: string): Promise<string> {
  const now = deps.now?.() ?? new Date();
  const job = await withTenant(deps.db, tenantId, (tx) => tx.renderJob.findUnique({ where: { id: jobId } }));
  if (!job || job.kind !== 'design' || !job.designId || (job.status !== 'queued' && job.status !== 'running'))
    return 'skipped';
  const req = ExportRequest.parse(job.request);
  const ws = job.workspaceId;
  const c = await loadDesignContext(deps, tenantId, job.designId);
  if (!c) {
    await setJob(deps, tenantId, jobId, ws, {
      status: 'failed',
      error: { code: 'not_found', message: 'design or template not found' },
      finishedAt: now,
    });
    return 'failed';
  }
  const formats = req.formats.filter((f) => c.master.formats.includes(f));
  const langs = req.langs.filter((l) => c.master.langs.includes(l));
  const checks: Check[] = langs.flatMap((l) => designDataChecks(c, l, now));
  if (blocked(checks) || !formats.length || !langs.length) {
    await setJob(deps, tenantId, jobId, ws, {
      status: 'blocked',
      checks: dedupe(checks),
      finishedAt: now,
      progress: 100,
    });
    return 'blocked';
  }
  await setJob(deps, tenantId, jobId, ws, { status: 'running', progress: 2 });
  const renderer = await deps.renderer();
  const fm = library().meta.fm;
  const ai = [...c.facts.values()].some((f) => f.aiGenerated);

  // Pass 1: render everything once at full quality and audit it.
  type Rendered = { format: string; lang: Lang; pngs: Buffer[]; audits: AuditResult[] };
  const rendered: Rendered[] = [];
  const pdfJobs: { format: string; lang: Lang }[] = [];
  for (const format of formats) {
    const kind = estimate(format, fm[format]!, 'standard').kind;
    for (const lang of langs) {
      if (kind === 'pdf') {
        pdfJobs.push({ format, lang });
        const { results } = await renderer.pdf(await frameArgs(deps, c, format, lang, 1600));
        rendered.push({ format, lang, pngs: [], audits: results.map((r) => r.audit!).filter(Boolean) });
      } else {
        const frames = await renderer.png(await frameArgs(deps, c, format, lang, 2400));
        rendered.push({
          format,
          lang,
          pngs: frames.map((f) => f.png),
          audits: frames.map((f) => f.result.audit!).filter(Boolean),
        });
      }
    }
  }
  const rc = renderChecks(rendered.flatMap((r) => r.audits));
  const all = dedupe([...checks, ...rc]);
  if (blocked(rc)) {
    await setJob(deps, tenantId, jobId, ws, {
      status: 'blocked',
      checks: all,
      finishedAt: new Date(),
      progress: 100,
    });
    return 'blocked';
  }
  await setJob(deps, tenantId, jobId, ws, { progress: 20, checks: all });

  const folderId = await withTenant(deps.db, tenantId, (tx) =>
    campaignFolder(tx, tenantId, ws, req.campaign, job.createdBy),
  );
  const outputs: ExportOutput[] = [];
  const packFiles: Record<string, Uint8Array> = {};
  const total = rendered.length * req.presets.length;
  let done = 0;
  const base = (format: string, lang: Lang, preset: Preset, ext: string) =>
    fileName({
      campaign: req.campaign,
      templateId: c.master.id,
      act: c.master.act,
      format,
      lang,
      preset,
      ext,
    });
  const keyFor = (name: string) => `exports/${tenantId}/${ws}/${jobId}/${name}`;
  const save = async (
    o: Omit<ExportOutput, 'assetId' | 'bytes'>,
    body: Buffer,
    mime: string,
    kind: 'image' | 'video' | 'document',
    extra: { width?: number | null; height?: number | null; durationMs?: number | null } = {},
  ) => {
    let file = body;
    let signed = false;
    if (
      ai &&
      deps.credentials &&
      (mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp' || mime === 'video/mp4')
    ) {
      file = await deps.credentials.signBuffer(body, mime, {
        title: o.name,
        source: 'composite',
        softwareAgent: 'DigiSol MediaDispatch Creative Studio',
      });
      signed = true;
    }
    const assetId = await storeGenerated(deps, tenantId, ws, job.createdBy, {
      kind,
      mime,
      body: file,
      key: keyFor(o.name),
      ...extra,
      source: 'export',
      aiGenerated: ai,
      c2pa: signed,
      altText: c.master.alt_text[o.lang as Lang] ?? c.master.alt_text.en ?? null,
      originalName: o.name,
      folderId,
      designId: c.design.id,
      rights: { consent: true, source: 'export', note: 'Made from an approved template after Brand Check' },
    });
    outputs.push({ ...o, assetId, bytes: file.length });
    if (req.pack && o.preset && o.preset !== 'standard') packFiles[o.name] = file;
  };

  await withTmp(async (dir) => {
    for (const r of rendered) {
      const fmt = fm[r.format]!;
      const kind = estimate(r.format, fmt, 'standard').kind;
      if (kind === 'video') {
        const W = fmt.W;
        const H = fmt.H;
        const seconds = fmt.video?.seconds ?? 15;
        const per = seconds / r.pngs.length + (r.pngs.length > 1 ? 0.4 : 0);
        const clips = [];
        for (const [i, png] of r.pngs.entries()) {
          const p = join(dir, `${r.format}-${r.lang}-${i}.png`);
          await writeFile(p, png);
          const clip = join(dir, `${r.format}-${r.lang}-${i}.mp4`);
          await stillToClip(p, clip, per, W, H);
          clips.push({ path: clip, seconds: per });
        }
        const silent = join(dir, `${r.format}-${r.lang}-silent.mp4`);
        const length = await joinClips(clips, silent);
        const content = applyDocument(c.master, { ...c.doc, lang: r.lang }).content[r.lang]!;
        const cues = templateCues(content, length);
        const master = await finishMaster({
          dir,
          video: silent,
          seconds: length,
          voice: null,
          music: req.music === 'none' ? null : req.music,
          cues,
          burnCaptions: req.burnCaptions,
          W,
          H,
        });
        const srtName = base(r.format, r.lang, 'standard', 'srt');
        const srt = Buffer.from(toSrt(cues));
        await save(
          {
            format: r.format,
            lang: r.lang,
            preset: null,
            frame: null,
            ext: 'srt',
            name: srtName.replace(/_standard\.srt$/, '.srt'),
            warning: null,
          },
          srt,
          'application/x-subrip',
          'document',
        );
        if (req.pack) packFiles[srtName.replace(/_standard\.srt$/, '.srt')] = srt;
        for (const preset of req.presets) {
          const enc = await encodePreset(master, dir, preset, req.targetMb, `${r.format}-${r.lang}`);
          await save(
            {
              format: r.format,
              lang: r.lang,
              preset,
              frame: null,
              ext: 'mp4',
              name: base(r.format, r.lang, preset, 'mp4'),
              warning: enc.warning,
            },
            enc.buffer,
            'video/mp4',
            'video',
            { width: enc.width, height: enc.height, durationMs: enc.durationMs },
          );
          await setJob(deps, tenantId, jobId, ws, {
            progress: Math.min(98, 20 + Math.round((++done / total) * 78)),
          });
        }
      } else if (kind === 'pdf') {
        for (const preset of req.presets) {
          const px = preset === 'standard' ? 3000 : preset === 'lite' ? 1600 : 1000;
          const { pdf } = await renderer.pdf(await frameArgs(deps, c, r.format, r.lang, px));
          const cap = PDF[preset].budgetKb;
          const warning =
            cap && pdf.length / 1024 > cap
              ? `PDF is ${Math.round(pdf.length / 1024)} KB, over the ${cap} KB ${preset} budget`
              : null;
          await save(
            {
              format: r.format,
              lang: r.lang,
              preset,
              frame: null,
              ext: 'pdf',
              name: base(r.format, r.lang, preset, 'pdf'),
              warning,
            },
            pdf,
            'application/pdf',
            'document',
          );
          await setJob(deps, tenantId, jobId, ws, {
            progress: Math.min(98, 20 + Math.round((++done / total) * 78)),
          });
        }
      } else {
        for (const preset of req.presets) {
          const est = estimate(r.format, fmt, preset);
          const ext = est.ext as 'webp' | 'jpg' | 'png';
          for (const [i, png] of r.pngs.entries()) {
            const enc = await encodeToBudget(png, ext, est.maxKb);
            const full = base(r.format, r.lang, preset, ext);
            const stem = full.endsWith(`.${ext}`) ? full.slice(0, -(ext.length + 1)) : full;
            const name = r.pngs.length > 1 ? `${stem}_${i + 1}.${ext}` : `${stem}.${ext}`;
            const mime = ext === 'jpg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
            const warning = enc.fitted
              ? null
              : `Could not reach ${est.maxKb} KB; smallest file is ${Math.round(enc.kb)} KB`;
            const m = await probeImage(enc.buffer);
            await save(
              {
                format: r.format,
                lang: r.lang,
                preset,
                frame: r.pngs.length > 1 ? i : null,
                ext,
                name,
                warning,
              },
              enc.buffer,
              mime,
              'image',
              m,
            );
          }
          await setJob(deps, tenantId, jobId, ws, {
            progress: Math.min(98, 20 + Math.round((++done / total) * 78)),
          });
        }
      }
    }
  });

  if (req.pack && Object.keys(packFiles).length) {
    const contents = [
      'DigiSol MediaDispatch · Low-bandwidth pack',
      `Campaign: ${req.campaign}`,
      `Template: ${c.master.id} (${c.master.name}) v${c.master.version}`,
      '',
      ...outputs
        .filter((o) => packFiles[o.name])
        .map(
          (o) => `${o.name}  ${(o.bytes / 1024).toFixed(0)} KB${o.warning ? `  WARNING: ${o.warning}` : ''}`,
        ),
    ].join('\n');
    const zip = Buffer.from(zipSync({ ...packFiles, 'CONTENTS.txt': strToU8(contents) }, { level: 6 }));
    const name = `${fileName({ campaign: req.campaign, templateId: c.master.id, act: c.master.act, format: 'pack', lang: langs.join('-'), preset: 'lite', ext: 'zip' }).replace('_lite.zip', '_low-bandwidth-pack.zip')}`;
    await save(
      { format: 'pack', lang: langs.join('-'), preset: null, frame: null, ext: 'zip', name, warning: null },
      zip,
      'application/zip',
      'document',
    );
  }
  await withTenant(deps.db, tenantId, (tx) =>
    tx.design.update({ where: { id: c.design.id }, data: { status: 'exported', brandCheck: all as never } }),
  );
  await setJob(deps, tenantId, jobId, ws, { status: 'done', progress: 100, outputs, finishedAt: new Date() });
  return 'done';
}

async function probeImage(buf: Buffer) {
  const { default: sharp } = await import('sharp');
  const m = await sharp(buf).metadata();
  return { width: m.width ?? null, height: m.height ?? null };
}

function dedupe(checks: Check[]): Check[] {
  const order = ['fail', 'blocking', 'warning', 'pass', 'not applicable'];
  const by = new Map<string, Check>();
  for (const c of checks) {
    const cur = by.get(c.rule);
    if (!cur || order.indexOf(c.status) < order.indexOf(cur.status)) by.set(c.rule, c);
  }
  return [...by.values()];
}
