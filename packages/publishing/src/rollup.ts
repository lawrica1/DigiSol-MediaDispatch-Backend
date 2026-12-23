/** Master post status from its platform versions ("Published to 6 of 7"). */
export type VersionState =
  'draft' | 'ready' | 'blocked' | 'queued' | 'publishing' | 'published' | 'failed' | 'handoff_pending';
export type MasterState =
  'publishing' | 'published' | 'partially_published' | 'failed' | 'queued' | 'scheduled';

export function rollup(versions: VersionState[], scheduledInFuture = false): MasterState {
  const done = versions.filter((v) => v === 'published' || v === 'handoff_pending').length;
  const failed = versions.filter((v) => v === 'failed').length;
  const active = versions.filter((v) => v === 'queued' || v === 'publishing').length;
  if (active > 0) {
    if (done === 0 && failed === 0 && versions.every((v) => v === 'queued'))
      return scheduledInFuture ? 'scheduled' : 'queued';
    return 'publishing';
  }
  if (done > 0 && failed === 0) return 'published';
  if (done > 0) return 'partially_published';
  return 'failed';
}

export function summary(versions: VersionState[]) {
  return {
    total: versions.length,
    published: versions.filter((v) => v === 'published').length,
    handoff: versions.filter((v) => v === 'handoff_pending').length,
    failed: versions.filter((v) => v === 'failed').length,
    pending: versions.filter((v) => v === 'queued' || v === 'publishing').length,
  };
}
