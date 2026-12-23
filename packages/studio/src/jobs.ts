import { withTenant } from '@md/db';
import { emit } from '@md/publishing';
import { runAiImageJob } from './ai.js';
import type { StudioDeps } from './deps.js';
import { runDesignExport } from './exports.js';
import { processUpload } from './uploads.js';
import { runVideoJob } from './video.js';
import { runVoiceJob } from './voice-job.js';

/**
 * Queue md-render: dispatches by render_jobs.kind. A job that throws is recorded as failed with a plain message
 * (no stack, no paths, no secrets) and is not retried by the queue; BullMQ's single retry covers a worker that died
 * mid-job, in which case the row is still "running" and the job runs again.
 */
export async function runRenderJob(deps: StudioDeps, tenantId: string, renderJobId: string): Promise<string> {
  const job = await withTenant(deps.db, tenantId, (tx) =>
    tx.renderJob.findUnique({ where: { id: renderJobId } }),
  );
  if (!job) return 'skipped';
  try {
    switch (job.kind) {
      case 'design':
        return await runDesignExport(deps, tenantId, renderJobId);
      case 'video':
        return await runVideoJob(deps, tenantId, renderJobId);
      case 'ai_image':
        return await runAiImageJob(deps, tenantId, renderJobId);
      case 'voice':
        return await runVoiceJob(deps, tenantId, renderJobId);
      default:
        throw new Error(`unknown render kind ${job.kind}`);
    }
  } catch (err) {
    deps.log.error({ err, renderJobId, kind: job.kind }, 'render job failed');
    await withTenant(deps.db, tenantId, (tx) =>
      tx.renderJob.update({
        where: { id: renderJobId },
        data: {
          status: 'failed',
          finishedAt: new Date(),
          error: {
            code: 'render_failed',
            message:
              'The file could not be made. Try again; if it fails again, contact support with this job number.',
          },
        },
      }),
    ).catch(() => undefined);
    // A video project left "generating"/"rendering" would refuse every edit: put it back to draft.
    if (job.videoId)
      await withTenant(deps.db, tenantId, (tx) =>
        tx.videoProject.update({ where: { id: job.videoId! }, data: { status: 'draft' } }),
      ).catch(() => undefined);
    await emit(deps.redis, tenantId, {
      type: 'render.updated',
      workspaceId: job.workspaceId,
      id: renderJobId,
      status: 'failed',
    }).catch(() => undefined);
    return 'failed';
  }
}

/** Queue md-media: scan and promote one upload. Errors propagate so the queue retries (clamd or storage hiccups). */
export function runMediaJob(deps: StudioDeps, tenantId: string, assetId: string): Promise<string> {
  return processUpload(deps, { tenantId, assetId });
}
