import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withTenant } from '@md/db';
import { probe, run } from '@md/media';
import { emit } from '@md/publishing';
import { campaignFolder, storeGenerated } from './assets.js';
import type { StudioDeps } from './deps.js';
import { VoiceOverRequest } from './requests.js';
import { withTmp } from './video-tools.js';
import { speak } from './voice.js';

/**
 * Voice-over job (queue md-render, kind "voice"): speaks the text with the chosen open voice, encodes it as AAC
 * (small enough for WhatsApp and slow networks) and stores it in the Media Library, labelled as AI-generated.
 * When no voice exists for the language the job is blocked with a plain reason, and nothing is charged.
 */
export async function runVoiceJob(deps: StudioDeps, tenantId: string, jobId: string): Promise<string> {
  const job = await withTenant(deps.db, tenantId, (tx) => tx.renderJob.findUnique({ where: { id: jobId } }));
  if (!job || job.kind !== 'voice' || (job.status !== 'queued' && job.status !== 'running')) return 'skipped';
  const ws = job.workspaceId;
  const req = VoiceOverRequest.parse(job.request);
  const set = async (data: Record<string, unknown>) => {
    await withTenant(deps.db, tenantId, (tx) =>
      tx.renderJob.update({ where: { id: jobId }, data: data as never }),
    );
    await emit(deps.redis, tenantId, {
      type: 'render.updated',
      workspaceId: ws,
      id: jobId,
      status: (data.status as string) ?? 'running',
    });
  };
  await set({ status: 'running', progress: 10 });
  return withTmp(async (dir) => {
    const clip = await speak(deps.tts, req.provider, req.text, req.lang, req.voice, dir, 'voice');
    if (!clip) {
      await set({
        status: 'blocked',
        progress: 100,
        finishedAt: new Date(),
        checks: [
          {
            id: 'voice_available',
            status: 'fail',
            message: `No ${req.provider === 'sandbox' ? 'sandbox' : 'self-hosted'} voice is available for this language yet.`,
          },
        ],
      });
      return 'blocked';
    }
    await set({ progress: 60 });
    const out = join(dir, 'voice.m4a');
    await run('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-i',
      clip.path,
      '-c:a',
      'aac',
      '-b:a',
      '64k',
      '-ac',
      '1',
      '-movflags',
      '+faststart',
      out,
    ]);
    const body = await readFile(out);
    const info = await probe(out);
    const folderId = await withTenant(deps.db, tenantId, (tx) =>
      campaignFolder(tx, tenantId, ws, req.campaign, job.createdBy),
    );
    const name = `${
      req.title
        .replace(/[^\p{L}\p{N} _-]+/gu, '')
        .trim()
        .slice(0, 60) || 'voice-over'
    }_${jobId.slice(-8)}.m4a`;
    const assetId = await storeGenerated(deps, tenantId, ws, job.createdBy, {
      kind: 'audio',
      mime: 'audio/mp4',
      body,
      key: `media/${tenantId}/${ws}/ai/${jobId}.m4a`,
      durationMs: info.durationMs ?? Math.round(clip.seconds * 1000),
      source: 'ai',
      aiGenerated: true,
      altText: `AI voice-over: ${req.text.slice(0, 200)}`,
      originalName: name,
      folderId,
      rights: {
        consent: true,
        source: 'ai',
        provider: req.provider,
        voice: req.voice,
        note: 'Synthetic voice; say so when published',
      },
    });
    await set({
      status: 'done',
      progress: 100,
      finishedAt: new Date(),
      outputs: [{ assetId, bytes: body.length, name }],
    });
    await emit(deps.redis, tenantId, {
      type: 'media.updated',
      workspaceId: ws,
      id: assetId,
      status: 'clean',
    });
    return 'done';
  });
}
