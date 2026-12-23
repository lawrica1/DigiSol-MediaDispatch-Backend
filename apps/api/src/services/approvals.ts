/**
 * Approvals & Workflow (3.4). A workspace may have workflows (ordered steps decided by a role, a named person or a
 * client through a review link). When a workflow applies to a post, the post cannot be scheduled until the approval
 * for its current revision is complete. Editing a post after a decision makes that approval stale.
 */
import { AppError, type Role } from '@md/core';
import { withTenant, type TenantTx } from '@md/db';
import {
  canDecide,
  decide,
  isStale,
  linkState,
  newReviewToken,
  hashToken,
  tokenMatches,
  validateWorkflow,
  type ApprovalState,
  type Decision,
  type StepStatus,
  type WorkflowStep,
} from '@md/engage';
import { emit } from '@md/publishing';
import type { AppContext } from '../context.js';
import { audit } from './audit.js';
import { allowed, memberNames, membersWith, must, topRole, type EActor } from './engage-common.js';
import { notifyMany } from './notify.js';
import { getPost } from './posts.js';
import { workflowFor, type AppliesTo } from './approval-gate.js';
import { emitEvent } from './settings.js';

export { approvalGate, afterEdit, type AppliesTo } from './approval-gate.js';

type WorkflowRow = Awaited<ReturnType<TenantTx['approvalWorkflow']['findFirstOrThrow']>>;
type ApprovalRow = Awaited<ReturnType<TenantTx['approval']['findFirstOrThrow']>> & {
  steps: Awaited<ReturnType<TenantTx['approvalStep']['findFirstOrThrow']>>[];
};

const DEFAULT_DUE_HOURS = 24;
const ROLE_NAMES: readonly string[] = [
  'tenant_owner',
  'workspace_admin',
  'marketing_manager',
  'content_creator',
  'community_manager',
  'analyst',
  'client_reviewer',
];

function workflowOut(w: WorkflowRow) {
  return {
    id: w.id,
    name: w.name,
    steps: w.steps as unknown as WorkflowStep[],
    appliesTo: w.appliesTo as unknown as AppliesTo,
    active: w.active,
    updatedAt: w.updatedAt,
  };
}

// ── Workflows ────────────────────────────────────────────────────────────────────────────────────────────────────

export async function listWorkflows(ctx: AppContext, a: EActor) {
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.approvalWorkflow.findMany({ where: { workspaceId: a.workspaceId }, orderBy: { createdAt: 'asc' } }),
  );
  return rows.map(workflowOut);
}

export async function saveWorkflow(
  ctx: AppContext,
  a: EActor,
  id: string | null,
  p: { name: string; steps: WorkflowStep[]; appliesTo: AppliesTo; active?: boolean | undefined },
) {
  must(a, 'workflow:manage');
  const errs = validateWorkflow(p.steps);
  p.steps.forEach((s, i) => {
    if (s.role && !ROLE_NAMES.includes(s.role)) errs.push(`step_${i}`);
  });
  if (p.appliesTo.scope === 'platforms' && !p.appliesTo.platforms?.length) errs.push('platforms');
  if (errs.length)
    throw new AppError(
      'validation_failed',
      'workflow invalid',
      Object.fromEntries(errs.map((e) => [e, 'invalid'])),
    );
  const w = await withTenant(ctx.db, a.tenantId, async (tx) => {
    for (const s of p.steps) {
      if (
        s.userId &&
        !(await tx.membership.findFirst({
          where: { userId: s.userId, OR: [{ workspaceId: a.workspaceId }, { workspaceId: null }] },
        }))
      )
        throw new AppError('validation_failed', 'approver not in workspace', { steps: 'unknown_user' });
    }
    const data = {
      name: p.name,
      steps: p.steps as object,
      appliesTo: p.appliesTo as object,
      active: p.active ?? true,
    };
    if (!id)
      return tx.approvalWorkflow.create({
        data: { ...data, tenantId: a.tenantId, workspaceId: a.workspaceId, createdBy: a.userId },
      });
    const cur = await tx.approvalWorkflow.findFirst({ where: { id, workspaceId: a.workspaceId } });
    if (!cur) throw new AppError('not_found');
    return tx.approvalWorkflow.update({ where: { id }, data });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: id ? 'workflow.updated' : 'workflow.created',
    entityType: 'approval_workflow',
    entityId: w.id,
    data: { steps: p.steps.length, active: w.active },
    ...a.meta,
  });
  return workflowOut(w);
}

// ── Approvals ────────────────────────────────────────────────────────────────────────────────────────────────────

function state(ap: ApprovalRow): ApprovalState {
  return {
    status: ap.status,
    currentStep: ap.currentStep,
    steps: ap.steps
      .sort((x, y) => x.position - y.position)
      .map((s) => ({
        position: s.position,
        approverRole: s.approverRole,
        approverUserId: s.approverUserId,
        guest: !s.approverRole && !s.approverUserId,
        decision: (s.decision && s.decision !== 'cancelled' ? s.decision : 'pending') as StepStatus,
      })),
  };
}

function decider(a: EActor, ap: ApprovalRow) {
  const step = ap.steps.find((s) => s.position === ap.currentStep);
  const role =
    step?.approverRole && a.roles.includes(step.approverRole as Role) ? step.approverRole : topRole(a.roles);
  return { id: a.userId, role };
}

function mayDecide(a: EActor, ap: ApprovalRow): boolean {
  if (!allowed(a, 'post:approve') && !allowed(a, 'review:respond')) return false;
  return canDecide(state(ap), decider(a, ap));
}

async function approvalsOut(
  ctx: AppContext,
  a: EActor,
  rows: ApprovalRow[],
  posts: Map<string, { title: string; revision: number; status: string; createdBy: string | null }>,
) {
  const names = await memberNames(
    ctx,
    a.tenantId,
    rows.flatMap((r) => [
      r.createdBy,
      ...r.steps.map((s) => s.decidedBy),
      ...r.steps.map((s) => s.approverUserId),
    ]),
  );
  const now = ctx.now();
  return rows.map((r) => {
    const p = posts.get(r.masterPostId);
    const steps = r.steps.sort((x, y) => x.position - y.position);
    return {
      id: r.id,
      postId: r.masterPostId,
      postTitle: p?.title ?? '',
      postStatus: p?.status ?? null,
      status: r.status,
      currentStep: r.currentStep,
      stale: r.status === 'approved' && !!p && isStale(r.postRevision, p.revision),
      dueAt: r.dueAt,
      overdue: r.status === 'pending' && !!r.dueAt && r.dueAt < now,
      requestedBy: r.createdBy,
      requestedByName: r.createdBy ? (names.get(r.createdBy) ?? null) : null,
      createdAt: r.createdAt,
      // Never offer a decision the API would refuse: nobody but a workspace manager decides their own request.
      canDecide: mayDecide(a, r) && (r.createdBy !== a.userId || allowed(a, 'workspace:manage')),
      steps: steps.map((s) => ({
        id: s.id,
        position: s.position,
        role: s.approverRole,
        userId: s.approverUserId,
        userName: s.approverUserId ? (names.get(s.approverUserId) ?? null) : null,
        guest: !s.approverRole && !s.approverUserId,
        guestEmail: s.guestEmail,
        guestName: s.guestName,
        link:
          !s.approverRole && !s.approverUserId
            ? linkState(
                { linkExpiresAt: s.linkExpiresAt, linkRevokedAt: s.linkRevokedAt, decision: s.decision },
                now,
              )
            : null,
        linkExpiresAt: s.linkExpiresAt,
        decision: s.decision,
        decidedAt: s.decidedAt,
        decidedByName: s.decidedBy ? (names.get(s.decidedBy) ?? null) : s.guestName,
        comment: s.comment,
      })),
    };
  });
}

async function loadPosts(tx: TenantTx, ids: string[]) {
  const ps = ids.length
    ? await tx.masterPost.findMany({
        where: { id: { in: ids } },
        select: { id: true, title: true, body: true, revision: true, status: true, createdBy: true },
      })
    : [];
  return new Map(
    ps.map((p) => [
      p.id,
      {
        title: p.title ?? p.body.slice(0, 80),
        revision: p.revision,
        status: p.status,
        createdBy: p.createdBy,
      },
    ]),
  );
}

export async function listApprovals(
  ctx: AppContext,
  a: EActor,
  q: { mine?: boolean | undefined; status?: string | undefined; postId?: string | undefined },
) {
  const { rows, posts } = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const rows = (await tx.approval.findMany({
      where: {
        workspaceId: a.workspaceId,
        ...(q.postId ? { masterPostId: q.postId } : {}),
        ...(q.status ? { status: q.status as ApprovalRow['status'] } : q.mine ? { status: 'pending' } : {}),
      },
      include: { steps: true },
      orderBy: { createdAt: 'desc' },
      take: 300,
    })) as ApprovalRow[];
    return { rows, posts: await loadPosts(tx, [...new Set(rows.map((r) => r.masterPostId))]) };
  });
  const out = await approvalsOut(ctx, a, rows, posts);
  return q.mine ? out.filter((x) => x.canDecide) : out;
}

async function loadApproval(tx: TenantTx, a: { workspaceId: string }, id: string) {
  const ap = (await tx.approval.findFirst({
    where: { id, workspaceId: a.workspaceId },
    include: { steps: true },
  })) as ApprovalRow | null;
  if (!ap) throw new AppError('not_found');
  return ap;
}

async function getApproval(ctx: AppContext, a: EActor, id: string) {
  const { ap, posts } = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const ap = await loadApproval(tx, a, id);
    return { ap, posts: await loadPosts(tx, [ap.masterPostId]) };
  });
  return (await approvalsOut(ctx, a, [ap], posts))[0]!;
}

/** People to tell that the current step is theirs (internal steps only; guests get the link by email). */
async function stepAudience(
  ctx: AppContext,
  a: { tenantId: string; workspaceId: string },
  step: { approverRole: string | null; approverUserId: string | null },
  except: string,
) {
  if (step.approverUserId) return [step.approverUserId].filter((u) => u !== except);
  if (!step.approverRole) return [];
  const all = await membersWith(ctx, a.tenantId, a.workspaceId, 'post:approve', except);
  const exact = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.membership.findMany({
      where: {
        tenantId: a.tenantId,
        role: step.approverRole as Role,
        OR: [{ workspaceId: a.workspaceId }, { workspaceId: null }],
      },
      select: { userId: true },
    }),
  );
  const ids = exact.map((m) => m.userId).filter((u) => u !== except);
  return ids.length ? [...new Set(ids)] : all;
}

export async function requestApproval(
  ctx: AppContext,
  a: EActor,
  postId: string,
  p: { workflowId?: string | undefined; note?: string | undefined },
) {
  if (!allowed(a, 'post:submit') && !allowed(a, 'post:create'))
    throw new AppError('forbidden', 'missing post:submit');
  const now = ctx.now();
  const created = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const post = await tx.masterPost.findFirst({
      where: { id: postId, workspaceId: a.workspaceId, deletedAt: null },
      include: { versions: { select: { platform: true } } },
    });
    if (!post) throw new AppError('not_found', 'post');
    if (!['draft', 'approved', 'failed'].includes(post.status))
      throw new AppError('conflict', `post is ${post.status}`);
    if (await tx.approval.findFirst({ where: { masterPostId: postId, status: 'pending' } }))
      throw new AppError('conflict', 'already in review', { approval: 'pending' });
    const w = p.workflowId
      ? await tx.approvalWorkflow.findFirst({
          where: { id: p.workflowId, workspaceId: a.workspaceId, active: true },
        })
      : await workflowFor(tx, a.workspaceId, {
          campaignId: post.campaignId,
          platforms: post.versions.map((v) => v.platform),
        });
    if (!w) throw new AppError('validation_failed', 'no workflow', { workflowId: 'none' });
    const steps = w.steps as unknown as WorkflowStep[];
    const hours = (w.appliesTo as unknown as AppliesTo).dueHours ?? DEFAULT_DUE_HOURS;
    const ap = await tx.approval.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: a.workspaceId,
        masterPostId: postId,
        workflowId: w.id,
        postRevision: post.revision,
        dueAt: new Date(now.getTime() + hours * 3_600_000),
        createdBy: a.userId,
        steps: {
          create: steps.map((s, i) => ({
            tenantId: a.tenantId,
            position: i,
            approverRole: (s.role as Role | undefined) ?? null,
            approverUserId: s.userId ?? null,
          })),
        },
      },
      include: { steps: true },
    });
    await tx.masterPost.update({ where: { id: postId }, data: { status: 'in_review' } });
    await tx.postEvent.create({
      data: {
        tenantId: a.tenantId,
        masterPostId: postId,
        type: 'approval_requested',
        fromStatus: post.status,
        toStatus: 'in_review',
        actorId: a.userId,
        data: { approvalId: ap.id, workflow: w.name },
      },
    });
    if (p.note)
      await tx.comment.create({
        data: {
          tenantId: a.tenantId,
          entityType: 'post',
          entityId: postId,
          body: p.note,
          authorId: a.userId,
          createdBy: a.userId,
        },
      });
    return { ap: ap as ApprovalRow, title: post.title ?? post.body.slice(0, 60) };
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'approval.requested',
    entityType: 'post',
    entityId: postId,
    data: { approvalId: created.ap.id },
    ...a.meta,
  });
  await emitEvent(ctx, a.tenantId, 'approval.requested', {
    approvalId: created.ap.id,
    postId,
    workspaceId: a.workspaceId,
  });
  const first = created.ap.steps.find((s) => s.position === 0)!;
  await notifyMany(ctx, a.tenantId, await stepAudience(ctx, a, first, a.userId), {
    event: 'approval.requested',
    severity: 'info',
    title: 'A post is waiting for your approval',
    body: created.title,
    link: `/approvals/my-approvals?approval=${created.ap.id}`,
    workspaceId: a.workspaceId,
  });
  await emit(ctx.redis, a.tenantId, {
    type: 'approval.updated',
    workspaceId: a.workspaceId,
    id: created.ap.id,
    status: 'pending',
  });
  return getApproval(ctx, a, created.ap.id);
}

interface DecisionResult {
  ap: ApprovalRow;
  next: ApprovalState;
  postId: string;
  title: string;
  requester: string | null;
}

/** Applies a decision inside a transaction (shared by people and guests). */
async function applyDecision(
  tx: TenantTx,
  ap: ApprovalRow,
  d: Decision,
  by: { userId?: string; guestName?: string },
  comment: string | undefined,
  now: Date,
): Promise<DecisionResult> {
  const post = await tx.masterPost.findUnique({ where: { id: ap.masterPostId } });
  if (!post) throw new AppError('not_found', 'post');
  if (isStale(ap.postRevision, post.revision))
    throw new AppError('conflict', 'post changed since the request', { approval: 'stale' });
  const st = state(ap);
  const next = decide(st, d);
  const step = ap.steps.find((s) => s.position === ap.currentStep)!;
  await tx.approvalStep.update({
    where: { id: step.id },
    data: {
      decision: d,
      decidedAt: now,
      decidedBy: by.userId ?? null,
      guestName: by.guestName ?? step.guestName,
      comment: comment ?? null,
    },
  });
  await tx.approval.update({
    where: { id: ap.id },
    data: {
      status: next.status,
      currentStep: next.currentStep,
      ...(next.currentStep !== ap.currentStep ? { remindedAt: null } : {}),
    },
  });
  const postStatus =
    next.status === 'approved' ? 'approved' : next.status === 'pending' ? 'in_review' : 'draft';
  await tx.masterPost.update({ where: { id: post.id }, data: { status: postStatus } });
  await tx.postEvent.create({
    data: {
      tenantId: ap.tenantId,
      masterPostId: post.id,
      type: `approval_${d}`,
      fromStatus: post.status,
      toStatus: postStatus,
      actorId: by.userId ?? null,
      actorType: by.userId ? 'user' : 'system',
      data: { approvalId: ap.id, step: ap.currentStep, ...(by.guestName ? { guest: by.guestName } : {}) },
    },
  });
  if (comment)
    await tx.comment.create({
      data: {
        tenantId: ap.tenantId,
        entityType: 'post',
        entityId: post.id,
        body: comment,
        authorId: by.userId ?? null,
        guestName: by.guestName ?? null,
        createdBy: by.userId ?? null,
      },
    });
  return { ap, next, postId: post.id, title: post.title ?? post.body.slice(0, 60), requester: ap.createdBy };
}

async function afterDecision(
  ctx: AppContext,
  scope: { tenantId: string; workspaceId: string },
  r: DecisionResult,
  actorId: string,
) {
  await emit(ctx.redis, scope.tenantId, {
    type: 'approval.updated',
    workspaceId: scope.workspaceId,
    id: r.ap.id,
    status: r.next.status,
  });
  await emit(ctx.redis, scope.tenantId, {
    type: 'post.updated',
    workspaceId: scope.workspaceId,
    id: r.postId,
  });
  if (r.next.status === 'pending') {
    const step = r.ap.steps.find((s) => s.position === r.next.currentStep)!;
    await notifyMany(ctx, scope.tenantId, await stepAudience(ctx, scope, step, actorId), {
      event: 'approval.requested',
      severity: 'info',
      title: 'A post is waiting for your approval',
      body: r.title,
      link: `/approvals/my-approvals?approval=${r.ap.id}`,
      workspaceId: scope.workspaceId,
    });
    return;
  }
  await emitEvent(ctx, scope.tenantId, 'approval.decided', {
    approvalId: r.ap.id,
    postId: r.postId,
    status: r.next.status,
    workspaceId: scope.workspaceId,
  });
  const label =
    r.next.status === 'approved'
      ? 'approved'
      : r.next.status === 'rejected'
        ? 'not approved'
        : 'sent back for changes';
  if (r.requester)
    await notifyMany(ctx, scope.tenantId, [r.requester], {
      event: 'approval.decided',
      severity: r.next.status === 'approved' ? 'info' : 'warning',
      title: `Post ${label}`,
      body: r.title,
      link: `/compose/master-post?post=${r.postId}`,
      workspaceId: scope.workspaceId,
    });
}

export async function decideApproval(ctx: AppContext, a: EActor, id: string, d: Decision, comment?: string) {
  if ((d === 'rejected' || d === 'changes_requested') && !comment?.trim())
    throw new AppError('validation_failed', 'say why', { comment: 'required' });
  const r = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const ap = await loadApproval(tx, a, id);
    if (!mayDecide(a, ap)) throw new AppError('forbidden', 'not your step');
    if (ap.createdBy === a.userId && !allowed(a, 'workspace:manage'))
      throw new AppError('forbidden', 'you asked for this approval', { approval: 'own_request' });
    return applyDecision(tx, ap, d, { userId: a.userId }, comment, ctx.now());
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: `approval.${d}`,
    entityType: 'post',
    entityId: r.postId,
    data: { approvalId: id, step: r.ap.currentStep },
    ...a.meta,
  });
  await afterDecision(ctx, a, r, a.userId);
  return getApproval(ctx, a, id);
}

export async function cancelApproval(ctx: AppContext, a: EActor, id: string) {
  const postId = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const ap = await loadApproval(tx, a, id);
    if (ap.status !== 'pending') throw new AppError('conflict', `approval is ${ap.status}`);
    if (ap.createdBy !== a.userId && !allowed(a, 'workflow:manage')) throw new AppError('forbidden');
    await tx.approval.update({ where: { id }, data: { status: 'cancelled' } });
    await tx.masterPost.update({ where: { id: ap.masterPostId }, data: { status: 'draft' } });
    await tx.postEvent.create({
      data: {
        tenantId: a.tenantId,
        masterPostId: ap.masterPostId,
        type: 'approval_cancelled',
        fromStatus: 'in_review',
        toStatus: 'draft',
        actorId: a.userId,
        data: { approvalId: id },
      },
    });
    return ap.masterPostId;
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'approval.cancelled',
    entityType: 'post',
    entityId: postId,
    data: { approvalId: id },
    ...a.meta,
  });
  return getApproval(ctx, a, id);
}

// ── Client review links (guests) ─────────────────────────────────────────────────────────────────────────────────

/** Creates (or replaces) the review link for the approval's current guest step. The raw link is returned once. */
export async function createReviewLink(
  ctx: AppContext,
  a: EActor,
  approvalId: string,
  p: { email: string; name?: string | undefined; send?: boolean | undefined },
) {
  if (!allowed(a, 'post:submit') && !allowed(a, 'workflow:manage')) throw new AppError('forbidden');
  const t = newReviewToken(ctx.now());
  const res = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const ap = await loadApproval(tx, a, approvalId);
    if (ap.status !== 'pending') throw new AppError('conflict', `approval is ${ap.status}`);
    const step = ap.steps.find((s) => s.position === ap.currentStep);
    if (!step || step.approverRole || step.approverUserId)
      throw new AppError('conflict', 'current step is not a client review', { step: 'not_guest' });
    await tx.approvalStep.update({
      where: { id: step.id },
      data: {
        guestEmail: p.email.toLowerCase(),
        guestName: p.name ?? null,
        reviewTokenHash: t.hash,
        linkExpiresAt: t.expiresAt,
        linkRevokedAt: null,
      },
    });
    const post = await tx.masterPost.findUnique({
      where: { id: ap.masterPostId },
      select: { title: true, body: true },
    });
    return { stepId: step.id, title: post?.title ?? post?.body.slice(0, 60) ?? '' };
  });
  const url = `${ctx.config.PUBLIC_WEB_URL}/review/${t.token}`;
  if (p.send !== false) {
    try {
      await ctx.mailer.send({
        to: p.email,
        template: 'review.link',
        subject: `Please review: ${res.title}`,
        text: `You have been asked to review a social media post before it is published.\n\nOpen the post (no account needed): ${url}\n\nThe link works for 7 days and only once.`,
      });
    } catch (err) {
      ctx.log.warn({ err }, 'review link email not queued');
    }
  }
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'review_link.created',
    entityType: 'approval_step',
    entityId: res.stepId,
    data: { approvalId },
    ...a.meta,
  });
  return { url, expiresAt: t.expiresAt, stepId: res.stepId };
}

export async function revokeReviewLink(ctx: AppContext, a: EActor, stepId: string) {
  if (!allowed(a, 'post:submit') && !allowed(a, 'workflow:manage')) throw new AppError('forbidden');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const s = await tx.approvalStep.findFirst({
      where: { id: stepId, approval: { workspaceId: a.workspaceId } },
    });
    if (!s || !s.reviewTokenHash) throw new AppError('not_found');
    await tx.approvalStep.update({ where: { id: stepId }, data: { linkRevokedAt: ctx.now() } });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'review_link.revoked',
    entityType: 'approval_step',
    entityId: stepId,
    ...a.meta,
  });
}

export async function listReviewLinks(ctx: AppContext, a: EActor) {
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.approvalStep.findMany({
      where: { reviewTokenHash: { not: null }, approval: { workspaceId: a.workspaceId } },
      include: { approval: { select: { id: true, masterPostId: true, status: true } } },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    }),
  );
  const posts = await withTenant(ctx.db, a.tenantId, (tx) =>
    loadPosts(tx, [...new Set(rows.map((r) => r.approval.masterPostId))]),
  );
  const now = ctx.now();
  return rows.map((s) => ({
    stepId: s.id,
    approvalId: s.approval.id,
    postId: s.approval.masterPostId,
    postTitle: posts.get(s.approval.masterPostId)?.title ?? '',
    guestEmail: s.guestEmail,
    guestName: s.guestName,
    state: linkState(
      { linkExpiresAt: s.linkExpiresAt, linkRevokedAt: s.linkRevokedAt, decision: s.decision },
      now,
    ),
    expiresAt: s.linkExpiresAt,
    decision: s.decision,
    decidedAt: s.decidedAt,
    comment: s.comment,
  }));
}

/**
 * Finds the step for a guest token. The token names no tenant, so the lookup by its hash runs on the system connection
 * (registered in docs/security/SYSTEM-ROLE-USES.md); everything after it runs under the tenant's RLS.
 */
async function guestStep(ctx: AppContext, token: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new AppError('not_found');
  const hit = await ctx.sysDb.approvalStep.findUnique({
    where: { reviewTokenHash: hashToken(token) },
    select: { id: true, tenantId: true },
  });
  if (!hit) throw new AppError('not_found');
  return withTenant(ctx.db, hit.tenantId, async (tx) => {
    const s = await tx.approvalStep.findUnique({
      where: { id: hit.id },
      include: { approval: { include: { steps: true } } },
    });
    if (!s || !s.reviewTokenHash || !tokenMatches(token, s.reviewTokenHash)) throw new AppError('not_found');
    return {
      step: s,
      ap: s.approval as ApprovalRow,
      tenantId: hit.tenantId,
      workspaceId: s.approval.workspaceId!,
    };
  });
}

/** What the guest sees: the post as it will go out, per channel. No internal names, ids or other posts. */
export async function guestView(ctx: AppContext, token: string) {
  const g = await guestStep(ctx, token);
  const st = linkState(
    { linkExpiresAt: g.step.linkExpiresAt, linkRevokedAt: g.step.linkRevokedAt, decision: g.step.decision },
    ctx.now(),
  );
  const ws = await withTenant(ctx.db, g.tenantId, (tx) =>
    tx.workspace.findUnique({ where: { id: g.workspaceId }, select: { name: true } }),
  );
  if (st !== 'active') return { state: st, workspace: ws?.name ?? '', decision: g.step.decision, post: null };
  const p = await getPost(
    ctx,
    { tenantId: g.tenantId, workspaceId: g.workspaceId, userId: g.ap.createdBy ?? g.step.id, meta: {} },
    g.ap.masterPostId,
  );
  return {
    state: st,
    workspace: ws?.name ?? '',
    guestName: g.step.guestName,
    expiresAt: g.step.linkExpiresAt,
    decision: null,
    post: {
      title: p.title,
      body: p.body,
      media: p.media.map((m) => ({
        kind: (m as { kind?: string }).kind ?? 'image',
        url: (m as { url?: string }).url ?? null,
        alt: (m as { alt?: string | null }).alt ?? null,
      })),
      versions: p.versions.map((v) => ({
        platform: v.platform,
        channelName: v.channelName,
        format: v.format,
        title: v.title,
        body: v.body,
        link: v.link,
      })),
      runAt: p.runAt,
    },
  };
}

export async function guestDecide(
  ctx: AppContext,
  token: string,
  d: Decision,
  p: { comment?: string | undefined; name: string },
) {
  if ((d === 'rejected' || d === 'changes_requested') && !p.comment?.trim())
    throw new AppError('validation_failed', 'say why', { comment: 'required' });
  const g = await guestStep(ctx, token);
  const now = ctx.now();
  if (
    linkState(
      { linkExpiresAt: g.step.linkExpiresAt, linkRevokedAt: g.step.linkRevokedAt, decision: g.step.decision },
      now,
    ) !== 'active'
  )
    throw new AppError('conflict', 'link no longer works', { link: 'inactive' });
  const r = await withTenant(ctx.db, g.tenantId, async (tx) => {
    const ap = await loadApproval(tx, { workspaceId: g.workspaceId }, g.ap.id);
    if (
      !canDecide(state(ap), { id: 'guest', role: 'guest', guest: true }) ||
      ap.steps.find((s) => s.position === ap.currentStep)?.id !== g.step.id
    )
      throw new AppError('conflict', 'not your turn', { link: 'not_current' });
    const res = await applyDecision(tx, ap, d, { guestName: p.name }, p.comment, now);
    // One decision per link: the token stops working after use.
    await tx.approvalStep.update({ where: { id: g.step.id }, data: { reviewTokenHash: null } });
    return res;
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: g.tenantId,
    workspaceId: g.workspaceId,
    actorId: null,
    actorType: 'system',
    action: `approval.guest_${d}`,
    entityType: 'post',
    entityId: r.postId,
    data: { approvalId: g.ap.id, guest: p.name },
  });
  await afterDecision(ctx, { tenantId: g.tenantId, workspaceId: g.workspaceId }, r, '');
  return { state: 'used' as const, decision: d };
}

// ── Comments & versions, audit trail ─────────────────────────────────────────────────────────────────────────────

export async function postThread(ctx: AppContext, a: EActor, postId: string) {
  const data = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const post = await tx.masterPost.findFirst({ where: { id: postId, workspaceId: a.workspaceId } });
    if (!post) throw new AppError('not_found');
    const comments = await tx.comment.findMany({
      where: { entityType: 'post', entityId: postId, deletedAt: null },
      orderBy: { createdAt: 'asc' },
    });
    const events = await tx.postEvent.findMany({
      where: { masterPostId: postId },
      orderBy: { createdAt: 'asc' },
      take: 300,
    });
    return { post, comments, events };
  });
  const names = await memberNames(ctx, a.tenantId, [
    ...data.comments.map((c) => c.authorId),
    ...data.events.map((e) => e.actorId),
  ]);
  return {
    post: {
      id: data.post.id,
      title: data.post.title ?? data.post.body.slice(0, 80),
      revision: data.post.revision,
      status: data.post.status,
    },
    comments: data.comments.map((c) => ({
      id: c.id,
      parentId: c.parentId,
      body: c.body,
      author: c.authorId ? (names.get(c.authorId) ?? null) : c.guestName,
      guest: !c.authorId,
      mine: c.authorId === a.userId,
      resolvedAt: c.resolvedAt,
      createdAt: c.createdAt,
    })),
    events: data.events.map((e) => ({
      id: e.id,
      type: e.type,
      fromStatus: e.fromStatus,
      toStatus: e.toStatus,
      actor: e.actorId ? (names.get(e.actorId) ?? null) : ((e.data as { guest?: string }).guest ?? null),
      actorType: e.actorType,
      data: e.data as Record<string, unknown>,
      createdAt: e.createdAt,
    })),
  };
}

export async function addComment(
  ctx: AppContext,
  a: EActor,
  postId: string,
  p: { body: string; parentId?: string | undefined },
) {
  if (!allowed(a, 'post:view')) throw new AppError('forbidden');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const post = await tx.masterPost.findFirst({
      where: { id: postId, workspaceId: a.workspaceId, deletedAt: null },
    });
    if (!post) throw new AppError('not_found');
    if (p.parentId && !(await tx.comment.findFirst({ where: { id: p.parentId, entityId: postId } })))
      throw new AppError('not_found', 'parent');
    await tx.comment.create({
      data: {
        tenantId: a.tenantId,
        entityType: 'post',
        entityId: postId,
        parentId: p.parentId ?? null,
        body: p.body,
        authorId: a.userId,
        createdBy: a.userId,
      },
    });
  });
  return postThread(ctx, a, postId);
}

export async function resolveComment(
  ctx: AppContext,
  a: EActor,
  postId: string,
  commentId: string,
  resolved: boolean,
) {
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const c = await tx.comment.findFirst({
      where: { id: commentId, entityType: 'post', entityId: postId, deletedAt: null },
    });
    if (!c) throw new AppError('not_found');
    const post = await tx.masterPost.findFirst({ where: { id: postId, workspaceId: a.workspaceId } });
    if (!post) throw new AppError('not_found');
    await tx.comment.update({ where: { id: commentId }, data: { resolvedAt: resolved ? ctx.now() : null } });
  });
  return postThread(ctx, a, postId);
}

/** Workspace-wide approval history (Approvals › Audit Trail): approval events across posts, newest first. */
export async function approvalTrail(ctx: AppContext, a: EActor, q: { limit?: number | undefined }) {
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.postEvent.findMany({
      where: { type: { startsWith: 'approval_' }, masterPost: { workspaceId: a.workspaceId } },
      orderBy: { createdAt: 'desc' },
      take: Math.min(q.limit ?? 200, 500),
      include: { masterPost: { select: { title: true, body: true } } },
    }),
  );
  const names = await memberNames(
    ctx,
    a.tenantId,
    rows.map((r) => r.actorId),
  );
  return rows.map((e) => ({
    id: e.id,
    postId: e.masterPostId,
    postTitle: e.masterPost.title ?? e.masterPost.body.slice(0, 80),
    type: e.type,
    actor: e.actorId ? (names.get(e.actorId) ?? null) : ((e.data as { guest?: string }).guest ?? null),
    guest: !e.actorId,
    data: e.data as Record<string, unknown>,
    createdAt: e.createdAt,
  }));
}
