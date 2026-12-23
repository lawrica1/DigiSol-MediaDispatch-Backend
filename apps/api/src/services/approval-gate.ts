/** The scheduling gate for Approvals & Workflow, kept apart so posts.ts can use it without importing the whole service. */
import { AppError } from '@md/core';
import type { TenantTx } from '@md/db';

export interface AppliesTo {
  /** all: every post; platforms: posts with a version on one of `platforms`; campaign: posts in a campaign */
  scope: 'all' | 'platforms' | 'campaign';
  platforms?: string[] | undefined;
  /** Hours each step has before a reminder (default 24). */
  dueHours?: number | undefined;
}

/** The first active workflow that applies to the post, or null (then no approval is needed). */
export async function workflowFor(
  tx: TenantTx,
  workspaceId: string,
  post: { campaignId: string | null; platforms: string[] },
) {
  const ws = await tx.approvalWorkflow.findMany({
    where: { workspaceId, active: true },
    orderBy: { createdAt: 'asc' },
  });
  return (
    ws.find((w) => {
      const t = w.appliesTo as unknown as AppliesTo;
      if (t.scope === 'campaign') return !!post.campaignId;
      if (t.scope === 'platforms') return post.platforms.some((p) => t.platforms?.includes(p));
      return true;
    }) ?? null
  );
}

/**
 * Scheduling gate, called by posts.schedule inside its transaction. Throws when a workflow applies and the post has no
 * complete approval for its current revision.
 */
export async function approvalGate(
  tx: TenantTx,
  workspaceId: string,
  post: { id: string; campaignId: string | null; revision: number; platforms: string[] },
) {
  const w = await workflowFor(tx, workspaceId, post);
  if (!w) return;
  const ok = await tx.approval.findFirst({
    where: { masterPostId: post.id, status: 'approved', postRevision: post.revision },
  });
  if (!ok) throw new AppError('conflict', 'approval needed', { approval: 'required' });
}

/** Called when a post's content changes: a pending approval is cancelled and the post goes back to draft. */
export async function afterEdit(tx: TenantTx, postId: string) {
  const p = await tx.masterPost.findUnique({ where: { id: postId }, select: { status: true } });
  const pending = await tx.approval.updateMany({
    where: { masterPostId: postId, status: 'pending' },
    data: { status: 'cancelled' },
  });
  if (p && (p.status === 'in_review' || p.status === 'approved'))
    await tx.masterPost.update({ where: { id: postId }, data: { status: 'draft' } });
  return pending.count;
}
