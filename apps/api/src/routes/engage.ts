/**
 * Plan, engage, measure (3.4): Campaigns (incl. Boost & Paid Ads), Calendar & Scheduler, Approvals & Workflow (incl.
 * the public client review page), Unified Inbox, Analytics & Reports, Notifications and Clients & Portfolio.
 * Workspace-scoped (X-Workspace-Id) except the review page, which is reached by a hashed, single-use token.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { BOOST_OBJECTIVES, REPORT_SECTIONS } from '@md/engage';
import type { AppContext } from '../context.js';
import { authenticate, meta, requireMfa, requirePermission, tenantScope } from '../http/middleware/core.js';
import { route } from '../openapi/route.js';
import type { EActor } from '../services/engage-common.js';
import * as analytics from '../services/analytics.js';
import * as approvals from '../services/approvals.js';
import * as calendar from '../services/calendar.js';
import * as campaigns from '../services/campaigns.js';
import * as clients from '../services/clients.js';
import * as inbox from '../services/inbox.js';
import * as notifications from '../services/notifications.js';

const Id = z.object({ id: z.uuid() });
const Day = z.iso.date();
const Any = z.looseObject({});
const List = z.array(Any);
const Created = z.object({ id: z.string() });
const Text = (max: number) => z.string().trim().min(1).max(max);
const Platform = z.enum([
  'facebook',
  'instagram',
  'whatsapp',
  'linkedin',
  'x',
  'youtube',
  'tiktok',
  'telegram',
  'google_business',
  'threads',
  'pinterest',
]);
const Period = z.object({ from: Day.optional(), to: Day.optional(), channelId: z.uuid().optional() });
const Rule = z.object({
  freq: z.enum(['daily', 'weekly', 'monthly']),
  interval: z.number().int().min(1).max(12),
  weekdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  monthDay: z.number().int().min(1).max(31).optional(),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  tz: z.string().max(60).optional(),
  start: Day,
  until: Day.optional(),
  count: z.number().int().min(1).max(500).optional(),
});
const WorkflowStep = z.object({
  role: z.string().max(40).optional(),
  userId: z.uuid().optional(),
  guest: z.boolean().optional(),
  label: z.string().max(60).optional(),
});
const ReportDefinition = z.object({
  sections: z.array(z.enum(REPORT_SECTIONS)).min(1).max(REPORT_SECTIONS.length),
  period: z.object({
    preset: z.enum(['last_7', 'last_28', 'last_month', 'custom']),
    from: Day.optional(),
    to: Day.optional(),
  }),
  campaignId: z.uuid().optional(),
  platform: Platform.optional(),
});
const Decision = z.enum(['approved', 'rejected', 'changes_requested']);
const Kpis = z.partialRecord(
  z.enum(['views', 'engagements', 'clicks', 'posts']),
  z.number().int().min(0).max(1_000_000_000),
);
const CampaignBody = z.object({
  name: Text(120),
  goal: z.enum(campaigns.GOALS),
  startDate: Day,
  endDate: Day,
  budgetMinor: z.number().int().min(0).max(1e12).optional(),
  currency: z.enum(['XAF', 'USD', 'EUR']).optional(),
  description: z.string().max(2000).optional(),
  offerCode: z.string().max(120).optional(),
  channels: z.array(Platform).max(12).optional(),
  kpis: Kpis.optional(),
  audience: z.looseObject({}).optional(),
});

export function engageRouter(ctx: AppContext): Router {
  const r = Router();
  const P = '/api';
  const ws = [authenticate(ctx), requireMfa(), tenantScope(ctx)];
  const actor = (req: Request): EActor => ({
    userId: req.auth!.sub,
    tenantId: req.scope!.tenantId,
    workspaceId: req.scope!.workspaceId!,
    roles: req.scope!.roles,
    keyScopes: req.scope!.keyScopes,
    keyOnly: req.scope!.keyOnly,
    meta: meta(req),
  });
  const can = (p: Parameters<typeof requirePermission>[0]) => [
    ...ws,
    requirePermission(p, { workspace: true }),
  ];

  // ── Campaigns ────────────────────────────────────────────────────────────────────────────────────────────────
  const T = ['Campaigns'];
  route(r, P, {
    method: 'get',
    path: '/campaigns',
    summary: 'Campaign list with post counts and spend',
    tags: T,
    middleware: can('campaign:view'),
    query: z.object({ status: z.enum(campaigns.STATUSES).optional(), q: z.string().max(100).optional() }),
    response: List,
    handler: async ({ query }, req) => campaigns.listCampaigns(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'post',
    path: '/campaigns',
    summary: 'Create a campaign',
    tags: T,
    middleware: can('campaign:manage'),
    body: CampaignBody,
    response: Any,
    status: 201,
    handler: async ({ body }, req) => campaigns.createCampaign(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'get',
    path: '/campaigns/pulse',
    summary: 'Campaign Pulse: active campaigns at a glance (Dashboard)',
    tags: T,
    middleware: can('campaign:view'),
    response: Any,
    handler: async (_i, req) => campaigns.campaignPulse(ctx, actor(req)),
  });
  route(r, P, {
    method: 'get',
    path: '/campaigns/:id',
    summary: 'One campaign',
    tags: T,
    middleware: can('campaign:view'),
    params: Id,
    response: Any,
    handler: async ({ params }, req) => campaigns.getCampaign(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'patch',
    path: '/campaigns/:id',
    summary: 'Update a campaign',
    tags: T,
    middleware: can('campaign:manage'),
    params: Id,
    body: CampaignBody.partial().extend({ status: z.enum(campaigns.STATUSES).optional() }),
    response: Any,
    handler: async ({ params, body }, req) => campaigns.updateCampaign(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'get',
    path: '/campaigns/:id/plan',
    summary: 'Content plan: the campaign’s posts',
    tags: T,
    middleware: can('campaign:view'),
    params: Id,
    response: List,
    handler: async ({ params }, req) => campaigns.contentPlan(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'put',
    path: '/campaigns/:id/plan',
    summary: 'Add posts to or remove posts from the campaign',
    tags: T,
    middleware: can('campaign:manage'),
    params: Id,
    body: z.object({
      add: z.array(z.uuid()).max(100).default([]),
      remove: z.array(z.uuid()).max(100).default([]),
    }),
    response: List,
    handler: async ({ params, body }, req) =>
      campaigns.setPlanPosts(ctx, actor(req), params.id, body.add, body.remove),
  });
  route(r, P, {
    method: 'get',
    path: '/campaigns/:id/variants',
    summary: 'A/B variants with their results',
    tags: T,
    middleware: can('campaign:view'),
    params: Id,
    response: List,
    handler: async ({ params }, req) => campaigns.listVariants(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/campaigns/:id/variants',
    summary: 'Add an A/B variant (at most 5)',
    tags: T,
    middleware: can('campaign:manage'),
    params: Id,
    body: z.object({ name: Text(60), masterPostId: z.uuid().optional() }),
    response: List,
    status: 201,
    handler: async ({ params, body }, req) => campaigns.addVariant(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'post',
    path: '/campaigns/:id/variants/:variantId/winner',
    summary: 'Declare the winning variant (needs 100 views each unless forced)',
    tags: T,
    middleware: can('campaign:manage'),
    params: z.object({ id: z.uuid(), variantId: z.uuid() }),
    body: z.object({ force: z.boolean().default(false) }),
    response: List,
    handler: async ({ params, body }, req) =>
      campaigns.pickWinner(ctx, actor(req), params.id, params.variantId, body.force),
  });
  route(r, P, {
    method: 'get',
    path: '/campaigns/:id/results',
    summary: 'Campaign results against its KPIs',
    tags: T,
    middleware: can('campaign:view'),
    params: Id,
    response: Any,
    handler: async ({ params }, req) => campaigns.campaignResults(ctx, actor(req), params.id),
  });

  const B = ['Boost & Paid Ads'];
  const Audience = z.object({
    countries: z.array(z.string().length(2)).max(10).optional(),
    cities: z.array(z.string().max(60)).max(20).optional(),
    ageMin: z.number().int().min(13).max(65).optional(),
    ageMax: z.number().int().min(13).max(65).optional(),
    interests: z.array(z.string().max(60)).max(20).optional(),
  });
  route(r, P, {
    method: 'get',
    path: '/boosts',
    summary: 'Boosts (paid promotion of published Meta posts)',
    tags: B,
    middleware: can('campaign:view'),
    query: z.object({ campaignId: z.uuid().optional(), status: z.string().max(30).optional() }),
    response: List,
    handler: async ({ query }, req) => campaigns.listBoosts(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'post',
    path: '/boosts',
    summary:
      'Draft a boost. Money only moves after a second person approves it, and only when ads are switched to live.',
    tags: B,
    middleware: can('boost:request'),
    body: z.object({
      postVersionId: z.uuid(),
      campaignId: z.uuid().optional(),
      objective: z.enum(BOOST_OBJECTIVES),
      budgetMinor: z.number().int().min(1).max(1e11),
      currency: z.enum(['XAF', 'USD', 'EUR']),
      startAt: z.coerce.date(),
      endAt: z.coerce.date(),
      audience: Audience.default({}),
    }),
    response: Any,
    status: 201,
    handler: async ({ body }, req) => campaigns.createBoost(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'post',
    path: '/boosts/:id/:action',
    summary: 'Submit, approve, reject, pause, resume or cancel a boost (two-person rule for approve/reject)',
    tags: B,
    middleware: can('boost:request'),
    params: z.object({
      id: z.uuid(),
      action: z.enum(['submit', 'approve', 'reject', 'pause', 'resume', 'cancel']),
    }),
    body: z.object({ note: z.string().max(500).optional() }),
    response: Any,
    handler: async ({ params, body }, req) =>
      campaigns.actOnBoost(ctx, actor(req), params.id, params.action, body.note),
  });

  // ── Calendar & Scheduler ─────────────────────────────────────────────────────────────────────────────────────
  const C = ['Calendar'];
  route(r, P, {
    method: 'get',
    path: '/calendar',
    summary: 'Posts, recurring runs, holidays and events in a date range (at most 62 days)',
    tags: C,
    middleware: can('post:view'),
    query: z.object({ from: Day, to: Day, channelId: z.uuid().optional(), campaignId: z.uuid().optional() }),
    response: Any,
    handler: async ({ query }, req) => calendar.calendar(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'post',
    path: '/calendar/posts/:id/move',
    summary: 'Move a scheduled post (drag and drop); Preflight runs again',
    tags: C,
    middleware: can('post:publish'),
    params: Id,
    body: z.object({ runAt: z.coerce.date() }),
    response: Any,
    handler: async ({ params, body }, req) => calendar.reschedule(ctx, actor(req), params.id, body.runAt),
  });
  route(r, P, {
    method: 'get',
    path: '/calendar/slots',
    summary: 'Queue time slots per channel',
    tags: C,
    middleware: can('post:view'),
    response: Any,
    handler: async (_i, req) => calendar.listSlots(ctx, actor(req)),
  });
  route(r, P, {
    method: 'put',
    path: '/calendar/slots/:channelId',
    summary: 'Replace a channel’s weekly time slots',
    tags: C,
    middleware: can('post:publish'),
    params: z.object({ channelId: z.uuid() }),
    body: z.object({
      slots: z
        .array(
          z.object({ weekday: z.number().int().min(0).max(6), minute: z.number().int().min(0).max(1439) }),
        )
        .max(70),
    }),
    response: Any,
    handler: async ({ params, body }, req) =>
      calendar.setSlots(ctx, actor(req), params.channelId, body.slots),
  });
  route(r, P, {
    method: 'post',
    path: '/calendar/queue/:id',
    summary: 'Add a post to the queue (next free time slot)',
    tags: C,
    middleware: can('post:publish'),
    params: Id,
    response: Any,
    handler: async ({ params }, req) => calendar.addToQueue(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/calendar/best-times',
    summary: 'Best-time suggestions from this workspace’s results (starting point until 20 posts)',
    tags: C,
    middleware: can('post:view'),
    query: z.object({ channelId: z.uuid().optional(), platform: Platform.optional() }),
    response: Any,
    handler: async ({ query }, req) => calendar.bestTimeSuggestions(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'get',
    path: '/calendar/events',
    summary: 'Cameroon holidays and the organisation’s own events for a year',
    tags: C,
    middleware: can('post:view'),
    query: z.object({ year: z.coerce.number().int().min(2020).max(2035) }),
    response: List,
    handler: async ({ query }, req) => calendar.listEvents(ctx, actor(req), query.year),
  });
  route(r, P, {
    method: 'post',
    path: '/calendar/events',
    summary: 'Add an event (launch, trade fair, client date)',
    tags: C,
    middleware: can('campaign:manage'),
    body: z.object({
      date: Day,
      nameEn: Text(120),
      nameFr: z.string().trim().max(120).optional(),
      kind: z.enum(['event', 'holiday', 'observance']).default('event'),
      workspaceOnly: z.boolean().optional(),
    }),
    response: Created,
    status: 201,
    handler: async ({ body }, req) => calendar.addEvent(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'post',
    path: '/calendar/events/:id/confirm',
    summary: 'Confirm an estimated holiday, optionally on the decreed date',
    tags: C,
    middleware: can('workspace:manage'),
    params: Id,
    body: z.object({ date: Day.optional() }),
    response: z.object({ id: z.string(), date: z.string() }),
    handler: async ({ params, body }, req) => calendar.confirmHoliday(ctx, actor(req), params.id, body.date),
  });
  route(r, P, {
    method: 'delete',
    path: '/calendar/events/:id',
    summary: 'Delete one of the organisation’s events',
    tags: C,
    middleware: can('campaign:manage'),
    params: Id,
    handler: async ({ params }, req) => calendar.deleteEvent(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/calendar/recurring',
    summary: 'Recurring posts with their next runs',
    tags: C,
    middleware: can('post:view'),
    response: List,
    handler: async (_i, req) => calendar.listRecurring(ctx, actor(req)),
  });
  route(r, P, {
    method: 'post',
    path: '/calendar/recurring',
    summary: 'Make a post recurring',
    tags: C,
    middleware: can('post:publish'),
    body: z.object({ postId: z.uuid(), rule: Rule }),
    response: Any,
    status: 201,
    handler: async ({ body }, req) => calendar.saveRecurring(ctx, actor(req), null, body),
  });
  route(r, P, {
    method: 'patch',
    path: '/calendar/recurring/:id',
    summary: 'Change or pause a recurring post',
    tags: C,
    middleware: can('post:publish'),
    params: Id,
    body: z.object({ rule: Rule, active: z.boolean().optional() }),
    response: Any,
    handler: async ({ params, body }, req) => calendar.saveRecurring(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'delete',
    path: '/calendar/recurring/:id',
    summary: 'Stop a recurring post',
    tags: C,
    middleware: can('post:publish'),
    params: Id,
    handler: async ({ params }, req) => calendar.deleteRecurring(ctx, actor(req), params.id),
  });

  // ── Approvals & Workflow ─────────────────────────────────────────────────────────────────────────────────────
  const A = ['Approvals'];
  route(r, P, {
    method: 'get',
    path: '/approvals',
    summary: 'Approvals (mine = waiting for me)',
    tags: A,
    middleware: can('post:view'),
    query: z.object({
      mine: z.stringbool().optional(),
      status: z.enum(['pending', 'approved', 'rejected', 'changes_requested', 'cancelled']).optional(),
      postId: z.uuid().optional(),
    }),
    response: List,
    handler: async ({ query }, req) => approvals.listApprovals(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'get',
    path: '/approvals/trail',
    summary: 'Approval history across posts (audit trail)',
    tags: A,
    middleware: can('post:view'),
    query: z.object({ limit: z.coerce.number().int().min(1).max(500).optional() }),
    response: List,
    handler: async ({ query }, req) => approvals.approvalTrail(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'post',
    path: '/posts/:id/approval',
    summary: 'Send a post for approval',
    tags: A,
    middleware: can('post:create'),
    params: Id,
    body: z.object({ workflowId: z.uuid().optional(), note: z.string().max(2000).optional() }),
    response: Any,
    status: 201,
    handler: async ({ params, body }, req) => approvals.requestApproval(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'post',
    path: '/approvals/:id/decision',
    summary: 'Approve, reject or ask for changes (a reason is required unless approving)',
    tags: A,
    middleware: can('post:view'),
    params: Id,
    body: z.object({ decision: Decision, comment: z.string().max(2000).optional() }),
    response: Any,
    handler: async ({ params, body }, req) =>
      approvals.decideApproval(ctx, actor(req), params.id, body.decision, body.comment),
  });
  route(r, P, {
    method: 'post',
    path: '/approvals/:id/cancel',
    summary: 'Withdraw an approval request',
    tags: A,
    middleware: can('post:view'),
    params: Id,
    response: Any,
    handler: async ({ params }, req) => approvals.cancelApproval(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/approvals/:id/review-link',
    summary: 'Create a client review link for the current step (shown once; valid 7 days, single use)',
    tags: A,
    middleware: can('post:view'),
    params: Id,
    body: z.object({
      email: z.email().max(200),
      name: z.string().trim().max(80).optional(),
      send: z.boolean().optional(),
    }),
    response: z.object({ url: z.string(), expiresAt: z.date(), stepId: z.string() }),
    status: 201,
    handler: async ({ params, body }, req) => approvals.createReviewLink(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'get',
    path: '/review-links',
    summary: 'Client review links and their state',
    tags: A,
    middleware: can('post:view'),
    response: List,
    handler: async (_i, req) => approvals.listReviewLinks(ctx, actor(req)),
  });
  route(r, P, {
    method: 'delete',
    path: '/review-links/:stepId',
    summary: 'Revoke a client review link',
    tags: A,
    middleware: can('post:view'),
    params: z.object({ stepId: z.uuid() }),
    handler: async ({ params }, req) => approvals.revokeReviewLink(ctx, actor(req), params.stepId),
  });
  route(r, P, {
    method: 'get',
    path: '/workflows',
    summary: 'Approval workflows',
    tags: A,
    middleware: can('post:view'),
    response: List,
    handler: async (_i, req) => approvals.listWorkflows(ctx, actor(req)),
  });
  const WorkflowBody = z.object({
    name: Text(80),
    steps: z.array(WorkflowStep).min(1).max(6),
    appliesTo: z.object({
      scope: z.enum(['all', 'platforms', 'campaign']),
      platforms: z.array(Platform).max(12).optional(),
      dueHours: z.number().int().min(1).max(336).optional(),
    }),
    active: z.boolean().optional(),
  });
  route(r, P, {
    method: 'post',
    path: '/workflows',
    summary: 'Create an approval workflow',
    tags: A,
    middleware: can('workflow:manage'),
    body: WorkflowBody,
    response: Any,
    status: 201,
    handler: async ({ body }, req) => approvals.saveWorkflow(ctx, actor(req), null, body),
  });
  route(r, P, {
    method: 'put',
    path: '/workflows/:id',
    summary: 'Change an approval workflow',
    tags: A,
    middleware: can('workflow:manage'),
    params: Id,
    body: WorkflowBody,
    response: Any,
    handler: async ({ params, body }, req) => approvals.saveWorkflow(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'get',
    path: '/posts/:id/thread',
    summary: 'Comments and version history of a post',
    tags: A,
    middleware: can('post:view'),
    params: Id,
    response: Any,
    handler: async ({ params }, req) => approvals.postThread(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/posts/:id/comments',
    summary: 'Comment on a post',
    tags: A,
    middleware: can('post:view'),
    params: Id,
    body: z.object({ body: Text(2000), parentId: z.uuid().optional() }),
    response: Any,
    status: 201,
    handler: async ({ params, body }, req) => approvals.addComment(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'patch',
    path: '/posts/:id/comments/:commentId',
    summary: 'Resolve or reopen a comment',
    tags: A,
    middleware: can('post:view'),
    params: z.object({ id: z.uuid(), commentId: z.uuid() }),
    body: z.object({ resolved: z.boolean() }),
    response: Any,
    handler: async ({ params, body }, req) =>
      approvals.resolveComment(ctx, actor(req), params.id, params.commentId, body.resolved),
  });

  // Public client review page (no account). Rate-limited per address; the token is hashed and single-use.
  const guestLimit = async (req: Request) => ctx.limiter.hit('guest:link', req.ip ?? 'unknown');
  const Token = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
  route(r, P, {
    method: 'get',
    path: '/review/:token',
    summary: 'Client review: the post as it will go out',
    tags: A,
    auth: false,
    params: Token,
    response: Any,
    handler: async ({ params }, req, res) => {
      await guestLimit(req);
      res.set('Cache-Control', 'no-store');
      res.set('Referrer-Policy', 'no-referrer');
      return approvals.guestView(ctx, params.token);
    },
  });
  route(r, P, {
    method: 'post',
    path: '/review/:token',
    summary: 'Client review: approve, reject or ask for changes',
    tags: A,
    auth: false,
    params: Token,
    body: z.object({ decision: Decision, comment: z.string().max(2000).optional(), name: Text(80) }),
    response: Any,
    handler: async ({ params, body }, req, res) => {
      await guestLimit(req);
      res.set('Cache-Control', 'no-store');
      return approvals.guestDecide(ctx, params.token, body.decision, body);
    },
  });

  // ── Unified Inbox ────────────────────────────────────────────────────────────────────────────────────────────
  const I = ['Inbox'];
  route(r, P, {
    method: 'get',
    path: '/inbox',
    summary: 'Conversations (comments, DMs, WhatsApp, mentions) with SLA state',
    tags: I,
    middleware: can('inbox:view'),
    query: z.object({
      kind: z.enum(['comment', 'direct_message', 'whatsapp', 'mention', 'review']).optional(),
      status: z.enum(['open', 'pending', 'closed']).optional(),
      assignee: z.union([z.literal('me'), z.literal('none'), z.uuid()]).optional(),
      channelId: z.uuid().optional(),
      priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(),
      sla: z.enum(['breached', 'due_soon']).optional(),
      q: z.string().max(100).optional(),
    }),
    response: List,
    handler: async ({ query }, req) => inbox.listThreads(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'get',
    path: '/inbox/counts',
    summary: 'Open and unread per kind, breaches, assigned to me',
    tags: I,
    middleware: can('inbox:view'),
    response: Any,
    handler: async (_i, req) => inbox.inboxCounts(ctx, actor(req)),
  });
  route(r, P, {
    method: 'get',
    path: '/inbox/sla',
    summary: 'Assignments & SLA board',
    tags: I,
    middleware: can('inbox:view'),
    response: Any,
    handler: async (_i, req) => inbox.slaBoard(ctx, actor(req)),
  });
  route(r, P, {
    method: 'get',
    path: '/inbox/:id',
    summary: 'One conversation with its messaging window and reply cost',
    tags: I,
    middleware: can('inbox:view'),
    params: Id,
    response: Any,
    handler: async ({ params }, req) => inbox.getThread(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'patch',
    path: '/inbox/:id',
    summary: 'Assign, prioritise, close or reopen',
    tags: I,
    middleware: can('inbox:view'),
    params: Id,
    body: z.object({
      status: z.enum(['open', 'pending', 'closed']).optional(),
      priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(),
      assigneeId: z.uuid().nullable().optional(),
    }),
    response: Any,
    handler: async ({ params, body }, req) => inbox.updateThread(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'post',
    path: '/inbox/:id/reply',
    summary:
      'Reply (sent by the worker). WhatsApp after 24 hours needs a template; paid replies need acceptCostMinor.',
    tags: I,
    middleware: can('inbox:reply'),
    params: Id,
    body: z.object({
      text: Text(4000),
      template: z
        .object({
          name: z.string().regex(/^[a-z0-9_]{1,60}$/),
          language: z.string().regex(/^[a-z]{2}(_[A-Z]{2})?$/),
        })
        .optional(),
      acceptCostMinor: z.number().int().min(0).optional(),
      close: z.boolean().optional(),
    }),
    response: Any,
    handler: async ({ params, body }, req) => {
      await ctx.limiter.hit('inbox:reply', req.auth!.sub);
      return inbox.reply(ctx, actor(req), params.id, body);
    },
  });
  route(r, P, {
    method: 'post',
    path: '/inbox/:id/messages/:messageId/retry',
    summary: 'Retry a failed reply',
    tags: I,
    middleware: can('inbox:reply'),
    params: z.object({ id: z.uuid(), messageId: z.uuid() }),
    response: Any,
    handler: async ({ params }, req) => inbox.retryReply(ctx, actor(req), params.id, params.messageId),
  });
  const SavedReply = z.object({
    title: Text(80),
    body: Text(2000),
    locale: z.enum(['en', 'fr', 'pcm']),
    shortcut: z
      .string()
      .regex(/^\/[a-z0-9-]{1,20}$/)
      .nullable()
      .optional(),
    kinds: z.array(z.string().max(20)).max(5).optional(),
  });
  route(r, P, {
    method: 'get',
    path: '/saved-replies',
    summary: 'Saved replies',
    tags: I,
    middleware: can('inbox:view'),
    response: List,
    handler: async (_i, req) => inbox.listSavedReplies(ctx, actor(req)),
  });
  route(r, P, {
    method: 'post',
    path: '/saved-replies',
    summary: 'Add a saved reply',
    tags: I,
    middleware: can('inbox:reply'),
    body: SavedReply,
    response: Created,
    status: 201,
    handler: async ({ body }, req) => inbox.saveSavedReply(ctx, actor(req), null, body),
  });
  route(r, P, {
    method: 'put',
    path: '/saved-replies/:id',
    summary: 'Change a saved reply',
    tags: I,
    middleware: can('inbox:reply'),
    params: Id,
    body: SavedReply,
    response: Created,
    handler: async ({ params, body }, req) => inbox.saveSavedReply(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'delete',
    path: '/saved-replies/:id',
    summary: 'Delete a saved reply',
    tags: I,
    middleware: can('inbox:reply'),
    params: Id,
    handler: async ({ params }, req) => inbox.deleteSavedReply(ctx, actor(req), params.id),
  });

  // ── Analytics & Reports ──────────────────────────────────────────────────────────────────────────────────────
  const N = ['Analytics'];
  route(r, P, {
    method: 'get',
    path: '/analytics/overview',
    summary: 'Totals, change against the previous period, daily series, top posts',
    tags: N,
    middleware: can('analytics:view'),
    query: Period,
    response: Any,
    handler: async ({ query }, req) => analytics.overview(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'get',
    path: '/analytics/platforms',
    summary: 'Results by platform and channel',
    tags: N,
    middleware: can('analytics:view'),
    query: Period,
    response: Any,
    handler: async ({ query }, req) => analytics.platforms(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'get',
    path: '/analytics/campaigns',
    summary: 'Results by campaign with spend',
    tags: N,
    middleware: can('analytics:view'),
    query: Period,
    response: Any,
    handler: async ({ query }, req) => analytics.campaignsReport(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'get',
    path: '/analytics/posts',
    summary: 'Post performance',
    tags: N,
    middleware: can('analytics:view'),
    query: Period.extend({
      platform: Platform.optional(),
      campaignId: z.uuid().optional(),
      sort: z.enum(['views', 'engagements', 'rate', 'recent']).optional(),
    }),
    response: Any,
    handler: async ({ query }, req) => analytics.postPerformance(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'get',
    path: '/analytics/audience',
    summary: 'Follower growth and contacts by language and region',
    tags: N,
    middleware: can('analytics:view'),
    query: Period,
    response: Any,
    handler: async ({ query }, req) => analytics.audience(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'get',
    path: '/analytics/export/:which',
    summary: 'Download a table as CSV (UTF-8 with BOM for Excel)',
    tags: N,
    middleware: can('analytics:view'),
    params: z.object({ which: z.enum(['posts', 'campaigns']) }),
    query: Period,
    handler: async ({ params, query }, req, res) => {
      const csv = await analytics.tableAsCsv(ctx, actor(req), params.which, query);
      res
        .status(200)
        .set({
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${params.which}.csv"`,
          'Cache-Control': 'no-store',
        })
        .send(csv);
    },
  });
  route(r, P, {
    method: 'get',
    path: '/competitors',
    summary: 'Competitors with their public counts over time',
    tags: N,
    middleware: can('analytics:view'),
    response: List,
    handler: async (_i, req) => analytics.listCompetitors(ctx, actor(req)),
  });
  const Competitor = z.object({
    name: Text(80),
    handles: z.partialRecord(Platform, z.string().trim().max(100)).default({}),
  });
  route(r, P, {
    method: 'post',
    path: '/competitors',
    summary: 'Track a competitor (at most 20)',
    tags: N,
    middleware: can('report:manage'),
    body: Competitor,
    response: Created,
    status: 201,
    handler: async ({ body }, req) => analytics.saveCompetitor(ctx, actor(req), null, body),
  });
  route(r, P, {
    method: 'put',
    path: '/competitors/:id',
    summary: 'Change a competitor',
    tags: N,
    middleware: can('report:manage'),
    params: Id,
    body: Competitor,
    response: Created,
    handler: async ({ params, body }, req) => analytics.saveCompetitor(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'post',
    path: '/competitors/:id/snapshots',
    summary: 'Record a competitor’s public follower count for a day',
    tags: N,
    middleware: can('report:manage'),
    params: Id,
    body: z.object({
      date: Day,
      platform: Platform,
      followers: z.number().int().min(0).max(1e10),
      posts: z.number().int().min(0).max(1e7).optional(),
      note: z.string().max(200).optional(),
    }),
    response: Any,
    status: 201,
    handler: async ({ params, body }, req) => analytics.addSnapshot(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'delete',
    path: '/competitors/:id',
    summary: 'Stop tracking a competitor',
    tags: N,
    middleware: can('report:manage'),
    params: Id,
    handler: async ({ params }, req) => analytics.deleteCompetitor(ctx, actor(req), params.id),
  });
  const Report = z.object({
    name: Text(120),
    definition: ReportDefinition,
    format: z.enum(analytics.FORMATS),
    locale: z.enum(['en', 'fr']),
    recipients: z.array(z.email().max(200)).max(20).default([]),
    schedule: Rule.nullable().optional(),
  });
  route(r, P, {
    method: 'get',
    path: '/reports',
    summary: 'Saved and scheduled reports with recent files',
    tags: N,
    middleware: can('analytics:view'),
    response: Any,
    handler: async (_i, req) => analytics.listReports(ctx, actor(req)),
  });
  route(r, P, {
    method: 'post',
    path: '/reports',
    summary: 'Save a report (optionally scheduled weekly or monthly)',
    tags: N,
    middleware: can('report:manage'),
    body: Report,
    response: Any,
    status: 201,
    handler: async ({ body }, req) => analytics.saveReport(ctx, actor(req), null, body),
  });
  route(r, P, {
    method: 'put',
    path: '/reports/:id',
    summary: 'Change a saved report',
    tags: N,
    middleware: can('report:manage'),
    params: Id,
    body: Report,
    response: Any,
    handler: async ({ params, body }, req) => analytics.saveReport(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'delete',
    path: '/reports/:id',
    summary: 'Delete a saved report',
    tags: N,
    middleware: can('report:manage'),
    params: Id,
    handler: async ({ params }, req) => analytics.deleteReport(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/reports/run',
    summary: 'Make a report file now (PDF, Excel or CSV)',
    tags: N,
    middleware: can('analytics:view'),
    body: z.object({
      reportId: z.uuid().optional(),
      definition: ReportDefinition.optional(),
      format: z.enum(analytics.FORMATS),
      locale: z.enum(['en', 'fr']).optional(),
      name: z.string().trim().max(120).optional(),
    }),
    response: Any,
    status: 202,
    handler: async ({ body }, req) => analytics.runReport(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'get',
    path: '/report-runs/:id',
    summary: 'State of a report file',
    tags: N,
    middleware: can('analytics:view'),
    params: Id,
    response: Any,
    handler: async ({ params }, req) => analytics.getRun(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/report-runs/:id/download',
    summary: 'Short-lived download link for a finished report file',
    tags: N,
    middleware: can('analytics:view'),
    params: Id,
    response: z.object({ url: z.string() }),
    handler: async ({ params }, req) => analytics.downloadRun(ctx, actor(req), params.id),
  });

  // ── Notifications ────────────────────────────────────────────────────────────────────────────────────────────
  const O = ['Notifications'];
  route(r, P, {
    method: 'get',
    path: '/notifications',
    summary: 'My notifications',
    tags: O,
    middleware: can('workspace:view'),
    query: z.object({ unread: z.stringbool().optional(), before: z.coerce.date().optional() }),
    response: Any,
    handler: async ({ query }, req) => notifications.listNotifications(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'post',
    path: '/notifications/read',
    summary: 'Mark notifications read',
    tags: O,
    middleware: can('workspace:view'),
    body: z.object({ ids: z.union([z.array(z.uuid()).max(200), z.literal('all')]) }),
    response: Any,
    handler: async ({ body }, req) => notifications.markRead(ctx, actor(req), body.ids),
  });
  route(r, P, {
    method: 'get',
    path: '/notifications/prefs',
    summary: 'My channels per event and quiet hours',
    tags: O,
    middleware: can('workspace:view'),
    response: Any,
    handler: async (_i, req) => notifications.myPrefs(ctx, actor(req)),
  });
  route(r, P, {
    method: 'put',
    path: '/notifications/prefs',
    summary: 'Change my channels per event and quiet hours',
    tags: O,
    middleware: can('workspace:view'),
    body: z.object({
      events: z
        .array(
          z.object({
            event: z.string().max(40),
            channels: z.array(z.enum(['in_app', 'email'])).max(2),
            digest: z.boolean(),
          }),
        )
        .max(40)
        .optional(),
      quietHours: z
        .object({ start: z.string(), end: z.string(), tz: z.string().max(60).optional() })
        .nullable()
        .optional(),
    }),
    response: Any,
    handler: async ({ body }, req) => notifications.setPrefs(ctx, actor(req), body),
  });
  const RuleBody = z.object({
    event: z.string().max(40),
    roles: z.array(z.string().max(40)).max(8).default([]),
    userIds: z.array(z.uuid()).max(20).default([]),
    channels: z
      .array(z.enum(['in_app', 'email']))
      .max(2)
      .default(['in_app']),
    critical: z.boolean().default(false),
    active: z.boolean().default(true),
  });
  route(r, P, {
    method: 'get',
    path: '/notification-rules',
    summary: 'Who else hears about team events',
    tags: O,
    middleware: can('notification:rules_manage'),
    response: List,
    handler: async (_i, req) => notifications.listRules(ctx, actor(req)),
  });
  route(r, P, {
    method: 'post',
    path: '/notification-rules',
    summary: 'Add a notification rule',
    tags: O,
    middleware: can('notification:rules_manage'),
    body: RuleBody,
    response: Created,
    status: 201,
    handler: async ({ body }, req) => notifications.saveRule(ctx, actor(req), null, body),
  });
  route(r, P, {
    method: 'put',
    path: '/notification-rules/:id',
    summary: 'Change a notification rule',
    tags: O,
    middleware: can('notification:rules_manage'),
    params: Id,
    body: RuleBody,
    response: Created,
    handler: async ({ params, body }, req) => notifications.saveRule(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'delete',
    path: '/notification-rules/:id',
    summary: 'Delete a notification rule',
    tags: O,
    middleware: can('notification:rules_manage'),
    params: Id,
    handler: async ({ params }, req) => notifications.deleteRule(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/notifications/delivery-log',
    summary: 'Delivery Log: every in-app and email delivery (addresses masked)',
    tags: O,
    middleware: can('notification:rules_manage'),
    query: z.object({
      status: z.string().max(20).optional(),
      channel: z.enum(['in_app', 'email']).optional(),
      before: z.coerce.date().optional(),
    }),
    response: Any,
    handler: async ({ query }, req) => notifications.deliveryLog(ctx, actor(req), query),
  });

  // ── Clients & Portfolio ──────────────────────────────────────────────────────────────────────────────────────
  const L = ['Clients & Portfolio'];
  route(r, P, {
    method: 'get',
    path: '/clients/portfolio',
    summary: 'Internal and client workspaces at a glance (never mixed in totals)',
    tags: L,
    middleware: can('client:manage'),
    response: Any,
    handler: async (_i, req) => clients.portfolio(ctx, actor(req)),
  });
  route(r, P, {
    method: 'get',
    path: '/clients/contracts',
    summary: 'Client contracts with hours used this month',
    tags: L,
    middleware: can('client:manage'),
    response: List,
    handler: async (_i, req) => clients.listContracts(ctx, actor(req)),
  });
  const Contract = z.object({
    workspaceId: z.uuid(),
    name: Text(120),
    startDate: Day,
    endDate: Day.nullable().optional(),
    retainerMinor: z.number().int().min(0).max(1e12),
    currency: z.enum(['XAF', 'USD', 'EUR']),
    cycle: z.enum(['monthly', 'quarterly', 'one_off']),
    hoursIncluded: z.number().int().min(0).max(10_000),
    status: z.enum(['draft', 'active', 'ended']),
    notes: z.string().max(2000).nullable().optional(),
  });
  route(r, P, {
    method: 'post',
    path: '/clients/contracts',
    summary: 'Add a client contract',
    tags: L,
    middleware: can('client:manage'),
    body: Contract,
    response: Created,
    status: 201,
    handler: async ({ body }, req) => clients.saveContract(ctx, actor(req), null, body),
  });
  route(r, P, {
    method: 'put',
    path: '/clients/contracts/:id',
    summary: 'Change a client contract',
    tags: L,
    middleware: can('client:manage'),
    params: Id,
    body: Contract,
    response: Created,
    handler: async ({ params, body }, req) => clients.saveContract(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'get',
    path: '/clients/time-spend',
    summary: 'Time and ad spend for a month',
    tags: L,
    middleware: can('client:manage'),
    query: z.object({
      month: z
        .string()
        .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
        .optional(),
      workspaceId: z.uuid().optional(),
    }),
    response: Any,
    handler: async ({ query }, req) => clients.timeAndSpend(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'post',
    path: '/clients/time',
    summary: 'Log time',
    tags: L,
    middleware: can('client:manage'),
    body: z.object({
      workspaceId: z.uuid(),
      date: Day,
      minutes: z
        .number()
        .int()
        .min(5)
        .max(24 * 60),
      activity: Text(200),
      campaignId: z.uuid().optional(),
      billable: z.boolean().default(true),
    }),
    response: Created,
    status: 201,
    handler: async ({ body }, req) => clients.addTime(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'delete',
    path: '/clients/time/:id',
    summary: 'Delete my time entry',
    tags: L,
    middleware: can('client:manage'),
    params: Id,
    handler: async ({ params }, req) => clients.deleteTime(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/clients/spend',
    summary: 'Record ad spend (append-only; a correction is a negative entry with a note)',
    tags: L,
    middleware: can('client:manage'),
    body: z.object({
      workspaceId: z.uuid(),
      date: Day,
      platform: Platform,
      amountMinor: z.number().int().min(-1e11).max(1e11),
      currency: z.enum(['XAF', 'USD', 'EUR']),
      campaignId: z.uuid().optional(),
      note: z.string().max(300).optional(),
    }),
    response: Created,
    status: 201,
    handler: async ({ body }, req) => clients.addSpend(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'get',
    path: '/clients/reports',
    summary: 'Report files in client workspaces',
    tags: L,
    middleware: can('client:manage'),
    response: Any,
    handler: async (_i, req) => clients.clientReports(ctx, actor(req)),
  });

  return r;
}
