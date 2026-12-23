/**
 * Security & Audit, Settings and Super Admin (3.6). Organisation routes run behind tenantScope and RBAC;
 * /admin/* routes run behind the Super Admin guard (hardware key + DigiSol network) and use md_system.
 */
import { Router, type Request, type RequestHandler } from 'express';
import { z } from 'zod';
import { AppError } from '@md/core';
import { KEY_SCOPES, WEBHOOK_EVENTS } from '@md/admin';
import type { AppContext } from '../context.js';
import { authenticate, meta, requireMfa, requirePermission, tenantScope } from '../http/middleware/core.js';
import { requireAdminAccess } from '../http/middleware/admin.js';
import { clearSessionCookies, setSessionCookies } from '../http/cookies.js';
import { route } from '../openapi/route.js';
import * as sec from '../services/security.js';
import * as set from '../services/settings.js';
import * as adm from '../services/admin.js';

const Id = z.object({ id: z.uuid() });
const Page = z.object({
  before: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const Scopes = z.array(z.string().max(40)).min(1).max(KEY_SCOPES.length);
const Event = z.enum(WEBHOOK_EVENTS);
const d = z.date();
const dn = z.date().nullable();

const KeyOut = z
  .object({
    id: z.string(),
    name: z.string(),
    prefix: z.string(),
    scopes: z.array(z.string()),
    workspaceId: z.string().nullable(),
    lastUsedAt: dn,
    lastUsedIp: z.string().nullable(),
    expiresAt: dn,
    revokedAt: dn,
    createdAt: d,
    createdBy: z.string().nullable(),
  })
  .openapi('ApiKey');
const NewKeyOut = KeyOut.extend({ secret: z.string() }).openapi('ApiKeyCreated');
const KeyIn = z.object({
  name: z.string().trim().min(2).max(80),
  scopes: Scopes,
  workspaceId: z.uuid().optional(),
  expiresInDays: z.coerce.number().int().min(1).max(365).optional(),
});

const DataRequestOut = z
  .object({
    id: z.string(),
    kind: z.string(),
    subjectType: z.string(),
    subjectId: z.string().nullable(),
    subjectLabel: z.string(),
    status: z.string(),
    reason: z.string(),
    requestedBy: z.string(),
    dueAt: d,
    notBefore: dn,
    resultExpiresAt: dn,
    summary: z.unknown(),
    certificateSha256: z.string().nullable(),
    hasCertificate: z.boolean(),
    hasDownload: z.boolean(),
    error: z.string().nullable(),
    completedAt: dn,
    createdAt: d,
  })
  .openapi('DataRequest');

const HookOut = z
  .object({
    id: z.string(),
    url: z.string(),
    description: z.string(),
    events: z.array(z.string()),
    active: z.boolean(),
    failingSince: dn,
    disabledReason: z.string().nullable(),
    createdAt: d,
    updatedAt: d,
  })
  .openapi('WebhookEndpoint');
const HookIn = z.object({
  url: z.url().max(500),
  description: z.string().trim().max(200).default(''),
  events: z.array(Event).min(1),
});

const TicketOut = z
  .object({
    id: z.string(),
    tenantId: z.string(),
    number: z.number(),
    subject: z.string(),
    category: z.string(),
    priority: z.string(),
    status: z.string(),
    createdBy: z.string(),
    assigneeId: z.string().nullable(),
    createdAt: d,
    updatedAt: d,
    closedAt: dn,
  })
  .openapi('SupportTicket');
const MessageOut = z.object({
  id: z.string(),
  authorId: z.string(),
  authorName: z.string().nullable(),
  fromStaff: z.boolean(),
  body: z.string(),
  createdAt: d,
});
const TicketStatus = z.enum(['open', 'waiting_on_customer', 'waiting_on_digisol', 'closed']);
const Prices = z.object({
  XAF: z.number().int().min(0).max(100_000_000).nullable(),
  USD: z.number().int().min(0).max(10_000_000).nullable(),
});

export function adminRouter(ctx: AppContext): Router {
  const r = Router();
  const P = '/api';
  const base = [authenticate(ctx), requireMfa()];
  const scoped = [...base, tenantScope(ctx)];
  // Managing keys, tokens and data requests needs a person, never another key.
  // Runs as middleware so a key is refused before its request body is read.
  const people: RequestHandler = (req, _res, next) => {
    next(req.auth?.via === 'api_key' ? new AppError('forbidden', 'not with an API key') : undefined);
  };
  const act = (req: Request): sec.SecActor => ({ userId: req.auth!.sub, scope: req.scope!, meta: meta(req) });
  const admin = [...base, requireAdminAccess(ctx)];
  const sa = (req: Request): adm.AdminActor => ({ userId: req.auth!.sub, meta: meta(req) });

  // ───────────── Security & Audit ─────────────
  route(r, P, {
    method: 'get',
    path: '/security/logins',
    summary: 'Sign-in activity of the organisation’s people (newest first)',
    tags: ['Security'],
    middleware: [...scoped, requirePermission('audit:view')],
    query: Page.extend({ result: z.enum(['all', 'ok', 'failed']).default('all') }),
    response: z.array(
      z.object({
        id: z.string(),
        action: z.string(),
        ok: z.boolean(),
        person: z.string().nullable(),
        email: z.string().nullable(),
        method: z.string().nullable(),
        ip: z.string().nullable(),
        device: z.string().nullable(),
        createdAt: d,
      }),
    ),
    handler: async ({ query }, req) => sec.listLogins(ctx, req.scope!, query),
  });
  route(r, P, {
    method: 'get',
    path: '/security/threats',
    summary: 'Blocked requests and suspicious sign-in events',
    tags: ['Security'],
    middleware: [...scoped, requirePermission('audit:view')],
    query: Page,
    response: z.array(
      z.object({
        id: z.string(),
        kind: z.string(),
        ip: z.string().nullable(),
        path: z.string().nullable(),
        actorId: z.string().nullable(),
        count: z.number(),
        createdAt: d,
      }),
    ),
    handler: async ({ query }, req) => sec.listThreats(ctx, req.scope!, query),
  });
  route(r, P, {
    method: 'get',
    path: '/security/scopes',
    summary: 'Permissions an API key or personal token may carry',
    tags: ['Security'],
    middleware: base,
    response: z.array(z.string()),
    handler: async () => [...KEY_SCOPES],
  });
  route(r, P, {
    method: 'get',
    path: '/security/api-keys',
    summary: 'Organisation API keys',
    tags: ['Security'],
    middleware: [...scoped, requirePermission('apikey:manage')],
    response: z.array(KeyOut),
    handler: async (_i, req) => sec.listKeys(ctx, req.scope!, 'org'),
  });
  route(r, P, {
    method: 'post',
    path: '/security/api-keys',
    summary: 'Create an organisation API key (the key is shown once)',
    tags: ['Security'],
    middleware: [...scoped, requirePermission('apikey:manage'), people],
    body: KeyIn,
    response: NewKeyOut,
    status: 201,
    handler: async ({ body }, req) => {
      return sec.createKey(ctx, act(req), 'org', body);
    },
  });
  route(r, P, {
    method: 'delete',
    path: '/security/api-keys/:id',
    summary: 'Revoke an organisation API key',
    tags: ['Security'],
    middleware: [...scoped, requirePermission('apikey:manage'), people],
    params: Id,
    handler: async ({ params }, req) => {
      await sec.revokeKey(ctx, act(req), params.id, 'org');
    },
  });
  route(r, P, {
    method: 'get',
    path: '/data-requests',
    summary: 'Data export and deletion requests',
    tags: ['Security'],
    middleware: [...scoped, requirePermission('data:export')],
    response: z.array(DataRequestOut),
    handler: async (_i, req) => sec.listDataRequests(ctx, req.scope!),
  });
  route(r, P, {
    method: 'post',
    path: '/data-requests',
    summary: 'Request an export or a deletion (organisation deletion waits 7 days)',
    tags: ['Security'],
    middleware: [...scoped, people],
    body: z.object({
      kind: z.enum(['export', 'deletion']),
      subjectType: z.enum(['user', 'contact', 'tenant']),
      subjectId: z.uuid().optional(),
      reason: z.string().trim().max(500).default(''),
      confirmName: z.string().max(200).optional(),
    }),
    response: DataRequestOut,
    status: 201,
    handler: async ({ body }, req) => {
      return sec.createDataRequest(ctx, act(req), body);
    },
  });
  route(r, P, {
    method: 'post',
    path: '/data-requests/:id/cancel',
    summary: 'Cancel a request that has not started (including during the cooling-off period)',
    tags: ['Security'],
    middleware: [...scoped, requirePermission('data:export'), people],
    params: Id,
    response: DataRequestOut,
    handler: async ({ params }, req) => {
      return sec.cancelDataRequest(ctx, act(req), params.id);
    },
  });
  route(r, P, {
    method: 'get',
    path: '/data-requests/:id/:file',
    summary: 'A 5-minute download link for the export zip or the deletion certificate',
    tags: ['Security'],
    middleware: [...scoped, requirePermission('data:export')],
    params: z.object({ id: z.uuid(), file: z.enum(['export', 'certificate']) }),
    response: z.object({ url: z.string() }),
    handler: async ({ params }, req) => sec.dataRequestFile(ctx, act(req), params.id, params.file),
  });

  // ───────────── Settings ─────────────
  route(r, P, {
    method: 'get',
    path: '/settings/workspace',
    summary: 'Settings of the current workspace',
    tags: ['Settings'],
    middleware: [...scoped, requirePermission('settings:workspace', { workspace: true })],
    response: z.object({
      id: z.string(),
      name: z.string(),
      slug: z.string(),
      type: z.string(),
      timezone: z.string(),
      locale: z.string(),
      division: z.string().nullable(),
      costCentre: z.string().nullable(),
      clientName: z.string().nullable(),
    }),
    handler: async (_i, req) => set.getWorkspaceSettings(ctx, req.scope!),
  });
  route(r, P, {
    method: 'patch',
    path: '/settings/workspace',
    summary: 'Rename the workspace or change its time zone and language',
    tags: ['Settings'],
    middleware: [...scoped, requirePermission('settings:workspace', { workspace: true })],
    body: z.object({
      name: z.string().trim().min(2).max(120).optional(),
      timezone: z.string().max(60).optional(),
      locale: z.enum(['en', 'fr']).optional(),
    }),
    response: z.object({
      id: z.string(),
      name: z.string(),
      slug: z.string(),
      type: z.string(),
      timezone: z.string(),
      locale: z.string(),
      division: z.string().nullable(),
      costCentre: z.string().nullable(),
      clientName: z.string().nullable(),
    }),
    handler: async ({ body }, req) => set.updateWorkspaceSettings(ctx, act(req), body),
  });
  route(r, P, {
    method: 'get',
    path: '/settings/integrations',
    summary: 'Which services are live or in test mode, and connected channels',
    tags: ['Settings'],
    middleware: [...scoped, requirePermission('settings:workspace')],
    response: z.object({
      services: z.array(
        z.object({
          id: z.string(),
          mode: z.enum(['live', 'test']),
          platforms: z.array(z.string()).optional(),
        }),
      ),
      channels: z.array(z.object({ platform: z.string(), status: z.string(), count: z.number() })),
    }),
    handler: async (_i, req) => set.integrations(ctx, req.scope!),
  });
  route(r, P, {
    method: 'get',
    path: '/webhooks-out/events',
    summary: 'Events a webhook endpoint can subscribe to',
    tags: ['Settings'],
    middleware: base,
    response: z.array(z.string()),
    handler: async () => [...WEBHOOK_EVENTS],
  });
  route(r, P, {
    method: 'get',
    path: '/webhooks-out',
    summary: 'Outbound webhook endpoints with 7-day delivery counts',
    tags: ['Settings'],
    middleware: [...scoped, requirePermission('webhook:manage')],
    response: z.array(
      HookOut.extend({
        last7Days: z.object({ delivered: z.number(), failed: z.number(), pending: z.number() }),
      }),
    ),
    handler: async (_i, req) => set.listWebhooks(ctx, req.scope!),
  });
  route(r, P, {
    method: 'post',
    path: '/webhooks-out',
    summary: 'Add an endpoint (the signing secret is shown once)',
    tags: ['Settings'],
    middleware: [...scoped, requirePermission('webhook:manage')],
    body: HookIn,
    response: HookOut.extend({ secret: z.string() }),
    status: 201,
    handler: async ({ body }, req) => set.createWebhook(ctx, act(req), body),
  });
  route(r, P, {
    method: 'patch',
    path: '/webhooks-out/:id',
    summary: 'Change an endpoint, or switch it off and on',
    tags: ['Settings'],
    middleware: [...scoped, requirePermission('webhook:manage')],
    params: Id,
    body: z.object({
      url: z.url().max(500).optional(),
      description: z.string().trim().max(200).optional(),
      events: z.array(Event).min(1).optional(),
      active: z.boolean().optional(),
    }),
    response: HookOut,
    handler: async ({ params, body }, req) => set.updateWebhook(ctx, act(req), params.id, body),
  });
  route(r, P, {
    method: 'delete',
    path: '/webhooks-out/:id',
    summary: 'Remove an endpoint',
    tags: ['Settings'],
    middleware: [...scoped, requirePermission('webhook:manage')],
    params: Id,
    handler: async ({ params }, req) => set.deleteWebhook(ctx, act(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/webhooks-out/:id/rotate-secret',
    summary: 'Replace the signing secret (the new one is shown once)',
    tags: ['Settings'],
    middleware: [...scoped, requirePermission('webhook:manage'), people],
    params: Id,
    response: z.object({ secret: z.string() }),
    handler: async ({ params }, req) => {
      return set.rotateWebhookSecret(ctx, act(req), params.id);
    },
  });
  route(r, P, {
    method: 'post',
    path: '/webhooks-out/:id/test',
    summary: 'Send a webhook.test event to this endpoint',
    tags: ['Settings'],
    middleware: [...scoped, requirePermission('webhook:manage')],
    params: Id,
    response: z.object({ deliveryId: z.string() }),
    status: 202,
    handler: async ({ params }, req) => set.testWebhook(ctx, act(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/webhooks-out/:id/deliveries',
    summary: 'Delivery log of an endpoint (newest first)',
    tags: ['Settings'],
    middleware: [...scoped, requirePermission('webhook:manage')],
    params: Id,
    query: Page,
    response: z.array(
      z.object({
        id: z.string(),
        messageId: z.string(),
        eventType: z.string(),
        status: z.string(),
        attempts: z.number(),
        responseStatus: z.number().nullable(),
        responseSnippet: z.string().nullable(),
        error: z.string().nullable(),
        durationMs: z.number().nullable(),
        nextAttemptAt: dn,
        deliveredAt: dn,
        createdAt: d,
        payload: z.unknown(),
      }),
    ),
    handler: async ({ params, query }, req) => set.listDeliveries(ctx, req.scope!, params.id, query),
  });
  route(r, P, {
    method: 'post',
    path: '/webhooks-out/deliveries/:id/retry',
    summary: 'Send a failed message again now',
    tags: ['Settings'],
    middleware: [...scoped, requirePermission('webhook:manage')],
    params: Id,
    status: 202,
    handler: async ({ params }, req) => set.retryDelivery(ctx, act(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/me/tokens',
    summary: 'My personal access tokens in this organisation',
    tags: ['Settings'],
    middleware: scoped,
    response: z.array(KeyOut),
    handler: async (_i, req) => sec.listKeys(ctx, req.scope!, 'personal', req.auth!.sub),
  });
  route(r, P, {
    method: 'post',
    path: '/me/tokens',
    summary: 'Create a personal access token (shown once; it can never do more than you can)',
    tags: ['Settings'],
    middleware: [...scoped, people],
    body: KeyIn.extend({ expiresInDays: z.coerce.number().int().min(1).max(365) }),
    response: NewKeyOut,
    status: 201,
    handler: async ({ body }, req) => {
      return sec.createKey(ctx, act(req), 'personal', body);
    },
  });
  route(r, P, {
    method: 'delete',
    path: '/me/tokens/:id',
    summary: 'Revoke one of my personal access tokens',
    tags: ['Settings'],
    middleware: [...scoped, people],
    params: Id,
    handler: async ({ params }, req) => {
      await sec.revokeKey(ctx, act(req), params.id, 'personal');
    },
  });
  route(r, P, {
    method: 'get',
    path: '/flags',
    summary: 'Feature flags that are on for this organisation',
    tags: ['Settings'],
    middleware: scoped,
    response: z.array(z.string()),
    handler: async (_i, req) => adm.flagsForTenant(ctx, req.scope!.tenantId),
  });

  // Support (customer side)
  route(r, P, {
    method: 'get',
    path: '/support/tickets',
    summary: 'This organisation’s support tickets',
    tags: ['Support'],
    middleware: scoped,
    response: z.array(TicketOut.extend({ _count: z.object({ messages: z.number() }) })),
    handler: async (_i, req) => adm.myTickets(ctx, req.scope!.tenantId),
  });
  route(r, P, {
    method: 'post',
    path: '/support/tickets',
    summary: 'Ask DigiSol support for help',
    tags: ['Support'],
    middleware: scoped,
    body: z.object({
      subject: z.string().trim().min(4).max(160),
      category: z.enum(['question', 'problem', 'billing', 'data_request', 'other']),
      priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
      body: z.string().trim().min(1).max(10_000),
    }),
    response: TicketOut,
    status: 201,
    handler: async ({ body }, req) =>
      adm.openTicket(ctx, req.scope!.tenantId, req.auth!.sub, body, meta(req)),
  });
  route(r, P, {
    method: 'get',
    path: '/support/tickets/:id',
    summary: 'A ticket and its messages',
    tags: ['Support'],
    middleware: scoped,
    params: Id,
    response: TicketOut.extend({ messages: z.array(MessageOut) }),
    handler: async ({ params }, req) => adm.getMyTicket(ctx, req.scope!.tenantId, params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/support/tickets/:id/messages',
    summary: 'Reply on a ticket',
    tags: ['Support'],
    middleware: scoped,
    params: Id,
    body: z.object({ body: z.string().trim().min(1).max(10_000) }),
    status: 201,
    handler: async ({ params, body }, req) =>
      adm.replyMyTicket(ctx, req.scope!.tenantId, req.auth!.sub, params.id, body.body),
  });
  route(r, P, {
    method: 'post',
    path: '/support/tickets/:id/close',
    summary: 'Close a ticket',
    tags: ['Support'],
    middleware: scoped,
    params: Id,
    handler: async ({ params }, req) => adm.closeMyTicket(ctx, req.scope!.tenantId, params.id),
  });

  // ───────────── Super Admin ─────────────
  route(r, P, {
    method: 'get',
    path: '/admin/tenants',
    summary: 'All organisations on the platform',
    tags: ['Super Admin'],
    middleware: admin,
    query: z.object({
      q: z.string().max(80).optional(),
      status: z.enum(['active', 'suspended', 'read_only', 'closed']).optional(),
    }),
    response: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        slug: z.string(),
        status: z.string(),
        country: z.string(),
        isPlatformOwner: z.boolean(),
        createdAt: d,
        closedAt: dn,
        members: z.number(),
        workspaces: z.number(),
        plan: z.string().nullable(),
        subscription: z.string().nullable(),
      }),
    ),
    handler: async ({ query }, _req) => adm.listTenants(ctx, query),
  });
  route(r, P, {
    method: 'patch',
    path: '/admin/tenants/:id',
    summary: 'Suspend, make read-only or reactivate an organisation',
    tags: ['Super Admin'],
    middleware: admin,
    params: Id,
    body: z.object({
      status: z.enum(['active', 'suspended', 'read_only']),
      reason: z.string().trim().min(10).max(500),
    }),
    handler: async ({ params, body }, req) =>
      adm.setTenantStatus(ctx, sa(req), params.id, body.status, body.reason),
  });
  route(r, P, {
    method: 'post',
    path: '/admin/tenants/:id/impersonate',
    summary: 'Open a read-only, time-boxed view of an organisation (audited)',
    tags: ['Super Admin'],
    middleware: admin,
    params: Id,
    body: z.object({
      reason: z.string().trim().min(10).max(500),
      minutes: z.coerce.number().int().min(5).max(adm.IMPERSONATION_MAX_MIN).default(15),
    }),
    response: z.object({ id: z.string(), tenantId: z.string(), tenantName: z.string(), expiresAt: d }),
    status: 201,
    handler: async ({ params, body }, req, res) => {
      const out = await adm.startImpersonation(ctx, sa(req), params.id, body.reason, body.minutes);
      setSessionCookies(res, ctx.config, out.session);
      return out.impersonation;
    },
  });
  route(r, P, {
    method: 'get',
    path: '/admin/impersonations',
    summary: 'Recent impersonation sessions',
    tags: ['Super Admin'],
    middleware: admin,
    query: z.object({ tenantId: z.uuid().optional() }),
    response: z.array(
      z.object({
        id: z.string(),
        tenantId: z.string(),
        adminUserId: z.string(),
        adminName: z.string().nullable(),
        reason: z.string(),
        startedAt: d,
        expiresAt: d,
        endedAt: dn,
      }),
    ),
    handler: async ({ query }) => adm.listImpersonations(ctx, query.tenantId),
  });
  route(r, P, {
    method: 'post',
    path: '/impersonation/end',
    summary: 'End the current impersonation session (sign in again afterwards)',
    tags: ['Super Admin'],
    middleware: base,
    handler: async (_i, req, res) => {
      const imp = req.auth!.imp;
      if (!imp) throw new AppError('conflict', 'not impersonating');
      await adm.endImpersonation(ctx, sa(req), imp.id, req.auth!.sid);
      clearSessionCookies(res, ctx.config);
    },
  });
  route(r, P, {
    method: 'get',
    path: '/admin/pricing',
    summary: 'Subscription plans and credit packs with their prices',
    tags: ['Super Admin'],
    middleware: admin,
    response: z.object({
      plans: z.array(
        z.object({
          id: z.string(),
          code: z.string(),
          name: z.string(),
          prices: z.unknown(),
          limits: z.unknown(),
          active: z.boolean(),
          updatedAt: d,
        }),
      ),
      packs: z.array(
        z.object({
          id: z.string(),
          code: z.string(),
          kind: z.string(),
          credits: z.number(),
          prices: z.unknown(),
          sample: z.boolean(),
          active: z.boolean(),
          sort: z.number(),
          updatedAt: d,
        }),
      ),
    }),
    handler: async () => adm.listPricing(ctx),
  });
  route(r, P, {
    method: 'patch',
    path: '/admin/plans/:code',
    summary: 'Change a plan’s name, prices (XAF, USD cents) or availability',
    tags: ['Super Admin'],
    middleware: admin,
    params: z.object({ code: z.string().regex(/^[a-z0-9-]{2,40}$/) }),
    body: z.object({
      name: z.string().trim().min(2).max(80).optional(),
      active: z.boolean().optional(),
      prices: Prices.optional(),
    }),
    handler: async ({ params, body }, req) => {
      await adm.updatePlan(ctx, sa(req), params.code, body);
    },
  });
  route(r, P, {
    method: 'patch',
    path: '/admin/packs/:code',
    summary: 'Price a credit pack for real (no longer sample-priced) or take it off sale',
    tags: ['Super Admin'],
    middleware: admin,
    params: z.object({ code: z.string().regex(/^[a-z0-9-]{2,40}$/) }),
    body: z.object({ active: z.boolean().optional(), prices: Prices.optional() }),
    handler: async ({ params, body }, req) => {
      await adm.updatePack(ctx, sa(req), params.code, body);
    },
  });
  route(r, P, {
    method: 'get',
    path: '/admin/credentials',
    summary: 'Platform app credentials: where each comes from and its last four characters',
    tags: ['Super Admin'],
    middleware: admin,
    response: z.array(
      z.object({
        key: z.string(),
        platform: z.string(),
        secret: z.boolean(),
        source: z.enum(['console', 'environment', 'missing']),
        last4: z.string().nullable(),
        updatedAt: dn,
      }),
    ),
    handler: async () => adm.listCredentials(ctx),
  });
  route(r, P, {
    method: 'put',
    path: '/admin/credentials/:key',
    summary: 'Set a platform app credential (sealed; used ahead of the environment)',
    tags: ['Super Admin'],
    middleware: admin,
    params: z.object({ key: z.string().regex(/^[a-z0-9_]+\.[a-z0-9_]+$/) }),
    body: z.object({ value: z.string().trim().min(4).max(4000) }),
    handler: async ({ params, body }, req) => adm.setCredential(ctx, sa(req), params.key, body.value),
  });
  route(r, P, {
    method: 'delete',
    path: '/admin/credentials/:key',
    summary: 'Remove a console value (the environment value applies again)',
    tags: ['Super Admin'],
    middleware: admin,
    params: z.object({ key: z.string().regex(/^[a-z0-9_]+\.[a-z0-9_]+$/) }),
    handler: async ({ params }, req) => adm.clearCredential(ctx, sa(req), params.key),
  });
  const FlagOut = z.object({
    id: z.string(),
    key: z.string(),
    tenantId: z.string().nullable(),
    tenantName: z.string().nullable(),
    enabled: z.boolean(),
    rollout: z.number(),
    description: z.string(),
    updatedAt: d,
  });
  route(r, P, {
    method: 'get',
    path: '/admin/flags',
    summary: 'Feature flags and per-organisation overrides',
    tags: ['Super Admin'],
    middleware: admin,
    response: z.array(FlagOut),
    handler: async () => adm.listFlags(ctx),
  });
  route(r, P, {
    method: 'put',
    path: '/admin/flags',
    summary: 'Create or change a flag (platform-wide, or an override for one organisation)',
    tags: ['Super Admin'],
    middleware: admin,
    body: z.object({
      key: z.string().max(80),
      tenantId: z.uuid().nullable().optional(),
      enabled: z.boolean(),
      rollout: z.coerce.number().int().min(0).max(100).default(100),
      description: z.string().trim().max(300).default(''),
    }),
    handler: async ({ body }, req) => {
      await adm.saveFlag(ctx, sa(req), body);
    },
  });
  route(r, P, {
    method: 'delete',
    path: '/admin/flags/:id',
    summary: 'Delete a flag row',
    tags: ['Super Admin'],
    middleware: admin,
    params: Id,
    handler: async ({ params }, req) => adm.deleteFlag(ctx, sa(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/admin/health',
    summary: 'Database, Redis, storage, worker and queue health, with provider modes',
    tags: ['Super Admin'],
    middleware: admin,
    response: z.object({
      status: z.enum(['ok', 'degraded', 'down']),
      checks: z.array(
        z.object({
          id: z.string(),
          status: z.enum(['ok', 'degraded', 'down']),
          detail: z.string(),
          ms: z.number(),
        }),
      ),
      queues: z.array(
        z.object({
          name: z.string(),
          waiting: z.number().nullable(),
          active: z.number().nullable(),
          delayed: z.number().nullable(),
          failed: z.number().nullable(),
        }),
      ),
      modes: z.record(z.string(), z.string()),
      environment: z.string(),
      checkedAt: d,
    }),
    handler: async () => adm.systemHealth(ctx),
  });
  route(r, P, {
    method: 'get',
    path: '/admin/tickets',
    summary: 'Support tickets across organisations (open ones unless a status is given)',
    tags: ['Super Admin'],
    middleware: admin,
    query: z.object({ status: TicketStatus.optional() }),
    response: z.array(TicketOut.extend({ tenantName: z.string().nullable(), messages: z.number() })),
    handler: async ({ query }) => adm.adminListTickets(ctx, query),
  });
  route(r, P, {
    method: 'get',
    path: '/admin/tickets/:id',
    summary: 'A ticket with its messages',
    tags: ['Super Admin'],
    middleware: admin,
    params: Id,
    response: TicketOut.extend({ tenantName: z.string().nullable(), messages: z.array(MessageOut) }),
    handler: async ({ params }) => adm.adminGetTicket(ctx, params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/admin/tickets/:id/messages',
    summary: 'Reply as DigiSol support',
    tags: ['Super Admin'],
    middleware: admin,
    params: Id,
    body: z.object({ body: z.string().trim().min(1).max(10_000), status: TicketStatus.optional() }),
    status: 201,
    handler: async ({ params, body }, req) => adm.adminReply(ctx, sa(req), params.id, body.body, body.status),
  });
  route(r, P, {
    method: 'patch',
    path: '/admin/tickets/:id',
    summary: 'Change a ticket’s status, priority or assignee',
    tags: ['Super Admin'],
    middleware: admin,
    params: Id,
    body: z.object({
      status: TicketStatus.optional(),
      priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(),
      assigneeId: z.uuid().nullable().optional(),
    }),
    handler: async ({ params, body }, req) => adm.adminUpdateTicket(ctx, sa(req), params.id, body),
  });

  return r;
}
