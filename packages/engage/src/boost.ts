/**
 * Boost & Paid Ads (Campaigns › Boost & Paid Ads). Meta only in 3.4 (research D6). Any spend needs two different people:
 * the requester can never approve. The database enforces this too (ad_boosts_two_person_check).
 */

export type BoostStatus =
  | 'draft'
  | 'pending_approval'
  | 'approved'
  | 'rejected'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type BoostAction =
  'submit' | 'approve' | 'reject' | 'launch' | 'pause' | 'resume' | 'complete' | 'fail' | 'cancel' | 'edit';

export const BOOST_OBJECTIVES = ['awareness', 'engagement', 'traffic', 'leads', 'messages'] as const;
export type BoostObjective = (typeof BOOST_OBJECTIVES)[number];

/** Smallest daily budget accepted, per currency, in minor units (configurable; Meta's own minimum still applies). */
export const MIN_DAILY_MINOR: Record<string, number> = { XAF: 1000, USD: 100, EUR: 100 };
export const MAX_DAYS = 90;

export interface BoostDraft {
  objective: string;
  budgetMinor: number;
  currency: string;
  startAt: Date;
  endAt: Date;
  audience: {
    countries?: string[];
    cities?: string[];
    ageMin?: number;
    ageMax?: number;
    interests?: string[];
  };
}

export function validateBoost(b: BoostDraft, now = new Date()): string[] {
  const errs: string[] = [];
  if (!(BOOST_OBJECTIVES as readonly string[]).includes(b.objective)) errs.push('objective');
  const min = MIN_DAILY_MINOR[b.currency];
  if (min === undefined) errs.push('currency');
  if (!Number.isInteger(b.budgetMinor) || b.budgetMinor <= 0) errs.push('budget');
  const days = (b.endAt.getTime() - b.startAt.getTime()) / 86_400_000;
  if (!(days > 0)) errs.push('dates');
  else if (days > MAX_DAYS) errs.push('too_long');
  if (b.startAt.getTime() < now.getTime() - 5 * 60_000) errs.push('start_past');
  if (min !== undefined && days > 0 && b.budgetMinor / Math.ceil(days) < min) errs.push('daily_too_low');
  const a = b.audience;
  if (a.ageMin !== undefined && (a.ageMin < 18 || a.ageMin > 65)) errs.push('age');
  if (a.ageMax !== undefined && (a.ageMax < 18 || a.ageMax > 65 || (a.ageMin ?? 18) > a.ageMax))
    errs.push('age');
  if (!a.countries?.length) errs.push('countries');
  return errs;
}

const TRANSITIONS: Record<BoostAction, [BoostStatus[], BoostStatus]> = {
  edit: [['draft', 'rejected'], 'draft'],
  submit: [['draft', 'rejected'], 'pending_approval'],
  approve: [['pending_approval'], 'approved'],
  reject: [['pending_approval'], 'rejected'],
  launch: [['approved'], 'running'],
  pause: [['running'], 'paused'],
  resume: [['paused'], 'running'],
  complete: [['running', 'paused'], 'completed'],
  fail: [['approved', 'running', 'paused'], 'failed'],
  cancel: [['draft', 'pending_approval', 'approved', 'running', 'paused', 'rejected'], 'cancelled'],
};

export interface Actor {
  id: string;
  /** May approve ad spend (permission `ads:approve`). */
  canApprove: boolean;
  system?: boolean;
}

export class BoostError extends Error {
  constructor(
    public code: 'not_allowed' | 'two_person' | 'not_approver' | 'system_only',
    message: string,
  ) {
    super(message);
  }
}

/** The next status, or a BoostError explaining why the action is refused. */
export function boostTransition(
  status: BoostStatus,
  action: BoostAction,
  actor: Actor,
  requestedBy: string,
): BoostStatus {
  const [from, to] = TRANSITIONS[action];
  if (!from.includes(status)) throw new BoostError('not_allowed', `cannot ${action} a ${status} boost`);
  if (action === 'approve' || action === 'reject') {
    if (!actor.canApprove) throw new BoostError('not_approver', 'this person may not approve ad spend');
    if (actor.id === requestedBy)
      throw new BoostError('two_person', 'the person who asked for the spend cannot approve it');
  }
  if ((action === 'launch' || action === 'complete' || action === 'fail') && !actor.system)
    throw new BoostError('system_only', `${action} is done by the scheduler`);
  return to;
}

/** Spend paced evenly over the run; used by the sandbox and for "on track" checks. */
export function expectedSpend(b: { budgetMinor: number; startAt: Date; endAt: Date }, at: Date): number {
  const total = b.endAt.getTime() - b.startAt.getTime();
  const done = Math.min(Math.max(at.getTime() - b.startAt.getTime(), 0), total);
  return Math.round((b.budgetMinor * done) / total);
}
