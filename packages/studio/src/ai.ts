import { withTenant } from '@md/db';
import { emit } from '@md/publishing';
import sharp from 'sharp';
import { campaignFolder, storeGenerated } from './assets.js';
import type { StudioDeps } from './deps.js';
import { AiImageRequest, aiImageChecks, estimateAiImage } from './requests.js';
import { cost, IMAGE_PROVIDERS, withinBudget } from './pricing.js';
import { monthSpendXaf } from './video.js';

const SIZE: Record<AiImageRequest['aspect'], [number, number]> = {
  '1:1': [1024, 1024],
  '4:5': [1024, 1280],
  '9:16': [1024, 1820],
  '16:9': [1820, 1024],
};

function esc(s: string) {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
}

/** Sandbox provider: a brand-gradient picture that says what it is. Never a real photo, never publishable as one. */
export async function sandboxImage(prompt: string, W: number, H: number, seed: number): Promise<Buffer> {
  const angle = (seed * 47) % 360;
  const words = prompt.split(/\s+/).slice(0, 14).join(' ');
  const fs = Math.round(Math.min(W, H) * 0.045);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
<defs><linearGradient id="g" gradientTransform="rotate(${angle} .5 .5)"><stop offset="0" stop-color="#3d3d7b"/><stop offset=".6" stop-color="#32a2db"/><stop offset="1" stop-color="#70c7e9"/></linearGradient></defs>
<rect width="100%" height="100%" fill="url(#g)"/>
<circle cx="${(W * (0.3 + (seed % 5) * 0.1)).toFixed(0)}" cy="${(H * 0.45).toFixed(0)}" r="${(Math.min(W, H) * 0.22).toFixed(0)}" fill="#ffffff" fill-opacity=".12"/>
<rect x="0" y="${H - fs * 4}" width="${W}" height="${fs * 4}" fill="#20262e" fill-opacity=".72"/>
<text x="${fs}" y="${H - fs * 2.4}" font-family="sans-serif" font-size="${fs}" fill="#ffffff">AI-generated (sandbox)</text>
<text x="${fs}" y="${H - fs * 1.1}" font-family="sans-serif" font-size="${Math.round(fs * 0.7)}" fill="#dfe7ef">${esc(words)}</text>
</svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
}

async function setJob(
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
 * AI image job (queue md-render, kind "ai_image"): checks provider, Content Credentials and budget, then makes each
 * image, charges it to the ledger, signs it (C2PA, trainedAlgorithmicMedia) and stores it in the Media Library under
 * the "AI" view. Fails closed: no credentials, no image.
 */
export async function runAiImageJob(deps: StudioDeps, tenantId: string, jobId: string): Promise<string> {
  const now = deps.now?.() ?? new Date();
  const job = await withTenant(deps.db, tenantId, (tx) => tx.renderJob.findUnique({ where: { id: jobId } }));
  if (!job || job.kind !== 'ai_image' || (job.status !== 'queued' && job.status !== 'running'))
    return 'skipped';
  const ws = job.workspaceId;
  const req = AiImageRequest.parse(job.request);
  const est = estimateAiImage(req, deps.usdToXaf);
  const [spent, wsRow] = await Promise.all([
    monthSpendXaf(deps, tenantId, ws, now),
    withTenant(deps.db, tenantId, (tx) => tx.workspace.findUnique({ where: { id: ws } })),
  ]);
  const checks = aiImageChecks(req, {
    credentials: !!deps.credentials,
    budget: withinBudget(spent, est.xaf, wsRow?.videoBudgetXaf ?? 0),
  });
  if (checks.some((c) => c.status === 'fail') || !deps.credentials) {
    await setJob(deps, tenantId, jobId, ws, { status: 'blocked', checks, progress: 100, finishedAt: now });
    return 'blocked';
  }
  await setJob(deps, tenantId, jobId, ws, { status: 'running', checks, progress: 5 });
  const [W, H] = SIZE[req.aspect];
  const folderId = await withTenant(deps.db, tenantId, (tx) =>
    campaignFolder(tx, tenantId, ws, req.campaign, job.createdBy),
  );
  const one = cost(IMAGE_PROVIDERS[req.provider], 1, deps.usdToXaf);
  const outputs: { assetId: string; bytes: number; name: string }[] = [];
  for (let i = 0; i < req.count; i++) {
    await withTenant(deps.db, tenantId, (tx) =>
      tx.generationCharge.create({
        data: {
          tenantId,
          workspaceId: ws,
          kind: 'image',
          provider: req.provider,
          units: 1,
          credits: one.credits,
          costXaf: one.xaf,
          createdBy: job.createdBy,
        },
      }),
    );
    const raw = await sandboxImage(req.prompt, W, H, i + 1);
    const name = `ai-image_${jobId.slice(-8)}_${i + 1}.jpg`;
    const body = await deps.credentials.signBuffer(raw, 'image/jpeg', {
      title: name,
      source: 'ai',
      softwareAgent: IMAGE_PROVIDERS[req.provider].name,
    });
    const thumb = await sharp(raw)
      .resize({ width: 480, height: 480, fit: 'inside' })
      .jpeg({ quality: 80 })
      .toBuffer();
    const thumbKey = `thumbs/${tenantId}/${ws}/${jobId}-${i + 1}.jpg`;
    await deps.storage.put(thumbKey, thumb, 'image/jpeg');
    const assetId = await storeGenerated(deps, tenantId, ws, job.createdBy, {
      kind: 'image',
      mime: 'image/jpeg',
      body,
      key: `media/${tenantId}/${ws}/ai/${jobId}-${i + 1}.jpg`,
      width: W,
      height: H,
      source: 'ai',
      aiGenerated: true,
      c2pa: true,
      altText: `AI-generated image: ${req.prompt.slice(0, 200)}`,
      originalName: name,
      folderId,
      thumbKey,
      rights: {
        consent: true,
        source: 'ai',
        provider: req.provider,
        prompt: req.prompt.slice(0, 600),
        note: 'AI-generated; label it when published',
      },
    });
    outputs.push({ assetId, bytes: body.length, name });
    await setJob(deps, tenantId, jobId, ws, { progress: 5 + Math.round(((i + 1) / req.count) * 90) });
  }
  await setJob(deps, tenantId, jobId, ws, { status: 'done', outputs, progress: 100, finishedAt: new Date() });
  await emit(deps.redis, tenantId, {
    type: 'media.updated',
    workspaceId: ws,
    id: outputs[0]?.assetId ?? jobId,
    status: 'clean',
  });
  return 'done';
}
