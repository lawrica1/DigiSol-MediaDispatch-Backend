import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Approvals & Workflow. A workflow is an ordered list of steps; each step is decided by a role, a named person or a
 * guest (client review link). An edit to the post after a decision makes the approval stale (revision check).
 */

export type Decision = 'approved' | 'rejected' | 'changes_requested';
export type StepStatus = 'pending' | Decision;

export interface WorkflowStep {
  role?: string;
  userId?: string;
  guest?: boolean;
  label?: string;
}

export interface StepState {
  position: number;
  approverRole?: string | null;
  approverUserId?: string | null;
  guest?: boolean;
  decision: StepStatus;
}

export interface ApprovalState {
  status: 'pending' | 'approved' | 'rejected' | 'changes_requested' | 'cancelled';
  currentStep: number;
  steps: StepState[];
}

export function validateWorkflow(steps: WorkflowStep[]): string[] {
  const errs: string[] = [];
  if (!steps.length) errs.push('empty');
  if (steps.length > 6) errs.push('too_many');
  steps.forEach((s, i) => {
    const kinds = [s.role, s.userId, s.guest].filter(Boolean).length;
    if (kinds !== 1) errs.push(`step_${i}`);
  });
  return errs;
}

export interface Decider {
  id: string;
  role: string;
  guest?: boolean;
}

const OWNERS = ['owner', 'tenant_owner', 'super_admin'];
const ADMINS = [...OWNERS, 'admin', 'workspace_admin'];

/** May this person decide the current step? Owners and admins may decide any internal step. */
export function canDecide(state: ApprovalState, who: Decider): boolean {
  if (state.status !== 'pending') return false;
  const step = state.steps[state.currentStep];
  if (!step || step.decision !== 'pending') return false;
  if (step.guest) return !!who.guest;
  if (who.guest) return false;
  if (step.approverUserId) return step.approverUserId === who.id || OWNERS.includes(who.role);
  if (step.approverRole) return step.approverRole === who.role || ADMINS.includes(who.role);
  return false;
}

/** Applies a decision to the current step and returns the new state (pure). */
export function decide(state: ApprovalState, decision: Decision): ApprovalState {
  const steps = state.steps.map((s, i) => (i === state.currentStep ? { ...s, decision } : s));
  if (decision === 'rejected') return { ...state, steps, status: 'rejected' };
  if (decision === 'changes_requested') return { ...state, steps, status: 'changes_requested' };
  const next = state.currentStep + 1;
  if (next >= steps.length) return { ...state, steps, status: 'approved', currentStep: state.currentStep };
  return { ...state, steps, currentStep: next };
}

/** An approval only counts for the revision it was given on. */
export function isStale(approvedRevision: number, currentRevision: number): boolean {
  return approvedRevision !== currentRevision;
}

// ── Guest review links (research D10) ──────────────────────────────────────────────────────────────────────────────

export const GUEST_LINK_DAYS = 7;

/** A new review token: the raw value goes in the link once; only its hash is stored. */
export function newReviewToken(now = new Date()): { token: string; hash: string; expiresAt: Date } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashToken(token), expiresAt: new Date(now.getTime() + GUEST_LINK_DAYS * 86_400_000) };
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Constant-time compare of a presented token with a stored hash. */
export function tokenMatches(token: string, storedHash: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token) || !/^[0-9a-f]{64}$/.test(storedHash)) return false;
  return timingSafeEqual(Buffer.from(hashToken(token), 'hex'), Buffer.from(storedHash, 'hex'));
}

export function linkState(
  s: { linkExpiresAt: Date | null; linkRevokedAt: Date | null; decision: string | null },
  now = new Date(),
): 'active' | 'expired' | 'revoked' | 'used' {
  if (s.linkRevokedAt) return 'revoked';
  if (s.decision) return 'used';
  if (!s.linkExpiresAt || s.linkExpiresAt.getTime() <= now.getTime()) return 'expired';
  return 'active';
}
