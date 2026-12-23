/**
 * Publishing core routes (3.2): Channels, Compose (posts, versions, Preflight, schedule, Fix & retry), media
 * picker and Dashboard. Every route is workspace-scoped (X-Workspace-Id) and runs through RLS via the services.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { PLATFORMS, type PlatformId } from '@md/connectors';
import type { AppContext } from '../context.js';
import { authenticate, meta, requireMfa, requirePermission, tenantScope } from '../http/middleware/core.js';
import { route } from '../openapi/route.js';
import * as channels from '../services/channels.js';
import * as posts from '../services/posts.js';

const Id = z.object({ id: z.uuid() });
const VersionParams = z.object({ id: z.uuid(), versionId: z.uuid() });
const Platform = z.enum(PLATFORMS as unknown as [PlatformId, ...PlatformId[]]);
const FixId = z.enum([
  'truncate_body',
  'trim_hashtags',
  'trim_mentions',
  'drop_extra_media',
  'title_from_body',
  'remove_link',
  'switch_to_inbox',
]);

const Bilingual = z.object({ en: z.string(), fr: z.string() });
const IssueOut = z
  .object({
    code: z.string(),
    severity: z.enum(['blocker', 'warning', 'tip']),
    field: z.string(),
    message: Bilingual,
    params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
    fix: z.object({ id: FixId }).optional(),
    source: z.string().optional(),
  })
  .openapi('PreflightIssue');

const ChannelOut = z
  .object({
    id: z.string(),
    platform: z.string(),
    name: z.string(),
    handle: z.string().nullable(),
    avatarUrl: z.string().nullable(),
    health: z.string(),
    healthDetail: z.string().nullable(),
    tokenExpiresAt: z.date().nullable(),
    expiresInDays: z.number().nullable(),
    lastHealthAt: z.date().nullable(),
    postingRules: z.record(z.string(), z.unknown()).nullable(),
    createdAt: z.date(),
  })
  .openapi('Channel');

const MediaOut = z
  .object({
    id: z.string(),
    kind: z.enum(['image', 'video', 'document']),
    mime: z.string(),
    url: z.string(),
    bytes: z.number(),
    width: z.number().optional(),
    height: z.number().optional(),
    durationMs: z.number().optional(),
    altText: z.string().optional(),
    isPlaceholder: z.boolean().optional(),
  })
  .openapi('MediaItem');

const StatusPair = z.object({ platform: z.string(), status: z.string() });

const VersionOut = z
  .object({
    id: z.string(),
    channelId: z.string(),
    channelName: z.string(),
    channelHandle: z.string().nullable(),
    channelHealth: z.string(),
    platform: z.string(),
    format: z.string(),
    title: z.string().nullable(),
    link: z.string().nullable(),
    body: z.string(),
    settings: z.record(z.string(), z.unknown()),
    alt: z.record(z.string(), z.string()),
    linked: z.boolean(),
    status: z.string(),
    issues: z.array(IssueOut),
    externalId: z.string().nullable(),
    externalUrl: z.string().nullable(),
    publishedAt: z.date().nullable(),
    lastError: z.record(z.string(), z.unknown()).nullable(),
    media: z.array(z.string()),
    job: z.object({ status: z.string(), attempt: z.number(), nextRunAt: z.date() }).nullable(),
  })
  .openapi('PostVersion');

const PostOut = z
  .object({
    id: z.string(),
    workspaceId: z.string(),
    title: z.string().nullable(),
    body: z.string(),
    link: z.string().nullable(),
    hashtags: z.array(z.string()),
    status: z.string(),
    aiAssisted: z.boolean(),
    createdAt: z.date(),
    updatedAt: z.date(),
    runAt: z.date().nullable(),
    timezone: z.string().nullable(),
    media: z.array(MediaOut.extend({ position: z.number() })),
    versions: z.array(VersionOut),
    events: z.array(
      z.object({
        id: z.string(),
        type: z.string(),
        fromStatus: z.string().nullable(),
        toStatus: z.string().nullable(),
        actorType: z.string(),
        data: z.record(z.string(), z.unknown()).nullable(),
        createdAt: z.date(),
        postVersionId: z.string().nullable(),
      }),
    ),
  })
  .openapi('Post');

const PostIn = z
  .object({
    title: z.string().trim().max(200).optional(),
    body: z.string().max(70_000),
    link: z
      .url({ protocol: /^https?$/ })
      .max(2048)
      .optional(),
    hashtags: z
      .array(z.string().regex(/^#?[\p{L}\p{N}_]{1,100}$/u))
      .max(60)
      .optional(),
    mediaIds: z.array(z.uuid()).max(35).default([]),
    channelIds: z.array(z.uuid()).max(50).default([]),
    aiAssisted: z.boolean().optional(),
  })
  .openapi('PostInput');

const VersionIn = z
  .object({
    body: z.string().max(70_000).optional(),
    title: z.string().max(200).optional(),
    link: z
      .url({ protocol: /^https?$/ })
      .max(2048)
      .optional(),
    settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
    alt: z.record(z.uuid(), z.string().max(1000)).optional(),
    linked: z.boolean().optional(),
  })
  .openapi('PostVersionPatch');

export function publishingRouter(ctx: AppContext): Router {
  const r = Router();
  const P = '/api';
  const ws = [authenticate(ctx), requireMfa(), tenantScope(ctx)];
  const actor = (req: Request): channels.Actor => ({
    userId: req.auth!.sub,
    tenantId: req.scope!.tenantId,
    workspaceId: req.scope!.workspaceId!,
    meta: meta(req),
  });
  const can = (p: Parameters<typeof requirePermission>[0]) => [
    ...ws,
    requirePermission(p, { workspace: true }),
  ];

  // ── Channels ──────────────────────────────────────────────────────────────────────────────────────────────────
  route(r, P, {
    method: 'get',
    path: '/channels/platforms',
    summary: 'Platforms, whether each is configured, capabilities and documented limits',
    tags: ['Channels'],
    middleware: can('channel:view'),
    response: z.array(
      z.looseObject({
        platform: z.string(),
        name: z.string(),
        connectFlow: z.string(),
        configured: z.boolean(),
      }),
    ),
    handler: async () => channels.platformCatalogue(ctx),
  });
  route(r, P, {
    method: 'get',
    path: '/channels',
    summary: 'Connected channels of the workspace with health and token expiry',
    tags: ['Channels'],
    middleware: can('channel:view'),
    response: z.array(ChannelOut),
    handler: async (_i, req) => channels.listChannels(ctx, actor(req)),
  });
  route(r, P, {
    method: 'post',
    path: '/channels/connect',
    summary: 'Start connecting a channel (returns the platform consent URL)',
    tags: ['Channels'],
    middleware: can('channel:connect'),
    body: z.object({ platform: Platform }),
    response: z.object({ url: z.string() }),
    handler: async ({ body }, req) => channels.startConnect(ctx, actor(req), body.platform),
  });
  // Browser redirect from the platform. A GET without a JSON body: always redirects back to the web app.
  r.get('/api/channels/callback', authenticate(ctx, { optional: true }), async (req, res) => {
    const q = z
      .object({
        code: z.string().max(2048).optional(),
        state: z.string().max(200).optional(),
        error: z.string().max(200).optional(),
      })
      .parse(req.query);
    if (!req.auth) {
      const u = new URL('/channels/add-channel', ctx.config.PUBLIC_WEB_URL);
      u.searchParams.set('error', 'signed_out');
      return res.redirect(303, u.toString());
    }
    res.redirect(303, await channels.finishConnect(ctx, q, req.auth.sub));
  });
  route(r, P, {
    method: 'get',
    path: '/channels/pick/:pick',
    summary: 'Accounts returned by the platform, waiting to be chosen',
    tags: ['Channels'],
    middleware: can('channel:connect'),
    params: z.object({ pick: z.string().regex(/^[A-Za-z0-9_-]{10,64}$/) }),
    response: z.object({
      platform: z.string(),
      workspaceId: z.string(),
      accounts: z.array(
        z.object({
          index: z.number(),
          name: z.string(),
          handle: z.string().nullable(),
          avatarUrl: z.string().nullable(),
        }),
      ),
    }),
    handler: async ({ params }, req) => channels.pendingPick(ctx, actor(req), params.pick),
  });
  route(r, P, {
    method: 'post',
    path: '/channels/pick/:pick',
    summary: 'Save the chosen accounts as channels',
    tags: ['Channels'],
    middleware: can('channel:connect'),
    params: z.object({ pick: z.string().regex(/^[A-Za-z0-9_-]{10,64}$/) }),
    body: z.object({ indexes: z.array(z.number().int().min(0).max(200)).min(1).max(50) }),
    response: z.object({ channelIds: z.array(z.string()) }),
    status: 201,
    handler: async ({ params, body }, req) =>
      channels.completePick(ctx, actor(req), params.pick, body.indexes),
  });
  route(r, P, {
    method: 'post',
    path: '/channels/manual',
    summary: 'Connect a channel that has no OAuth flow (Telegram: add the bot as admin, then give the chat)',
    tags: ['Channels'],
    middleware: can('channel:connect'),
    body: z.object({ platform: Platform, chat: z.string().trim().min(2).max(120) }),
    response: z.object({ channelIds: z.array(z.string()) }),
    status: 201,
    handler: async ({ body }, req) =>
      channels.connectManual(ctx, actor(req), body.platform, { chat: body.chat }),
  });
  route(r, P, {
    method: 'delete',
    path: '/channels/:id',
    summary: 'Disconnect a channel (deletes its tokens; queued posts for it fail with a clear reason)',
    tags: ['Channels'],
    middleware: can('channel:manage'),
    params: Id,
    response: z.object({ cancelledJobs: z.number() }),
    handler: async ({ params }, req) => channels.disconnect(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/channels/:id/health',
    summary: 'Check a channel now',
    tags: ['Channels'],
    middleware: can('channel:view'),
    params: Id,
    response: z.object({ health: z.string(), detail: z.string().nullable() }),
    handler: async ({ params }, req) => channels.checkHealth(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/channels/:id/targets',
    summary: 'Sub-targets of a channel (Pinterest boards)',
    tags: ['Channels'],
    middleware: can('channel:view'),
    params: Id,
    response: z.array(z.object({ id: z.string(), name: z.string() })),
    handler: async ({ params }, req) => channels.listTargets(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'put',
    path: '/channels/:id/rules',
    summary: 'Posting rules: signature, default hashtags, default board, language',
    tags: ['Channels'],
    middleware: can('channel:manage'),
    params: Id,
    body: z.object({
      signature: z.string().max(300).optional(),
      defaultHashtags: z
        .array(z.string().regex(/^#?[\p{L}\p{N}_]{1,100}$/u))
        .max(30)
        .optional(),
      boardId: z.string().max(100).optional(),
      language: z.enum(['en', 'fr']).optional(),
    }),
    handler: async ({ params, body }, req) => channels.setPostingRules(ctx, actor(req), params.id, body),
  });

  // ── Compose and publishing ────────────────────────────────────────────────────────────────────────────────────
  route(r, P, {
    method: 'get',
    path: '/posts',
    summary: 'Posts of the workspace, newest change first',
    tags: ['Posts'],
    middleware: can('post:view'),
    query: z.object({
      status: z
        .enum([
          'draft',
          'in_review',
          'approved',
          'scheduled',
          'queued',
          'publishing',
          'published',
          'partially_published',
          'failed',
          'cancelled',
        ])
        .optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
    }),
    response: z.array(
      z.object({
        id: z.string(),
        title: z.string().nullable(),
        excerpt: z.string(),
        status: z.string(),
        runAt: z.date().nullable(),
        updatedAt: z.date(),
        platforms: z.array(StatusPair),
      }),
    ),
    handler: async ({ query }, req) => posts.listPosts(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'post',
    path: '/posts',
    summary: 'Create a post (one version per chosen channel) and run Preflight',
    tags: ['Posts'],
    middleware: can('post:create'),
    body: PostIn,
    response: PostOut,
    status: 201,
    handler: async ({ body }, req) => posts.createPost(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'get',
    path: '/posts/:id',
    summary: 'A post with its versions, Preflight results, attempts and history',
    tags: ['Posts'],
    middleware: can('post:view'),
    params: Id,
    response: PostOut,
    handler: async ({ params }, req) => posts.getPost(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'put',
    path: '/posts/:id',
    summary: 'Update the master text, media and channels (linked versions follow)',
    tags: ['Posts'],
    middleware: can('post:create'),
    params: Id,
    body: PostIn,
    response: PostOut,
    handler: async ({ params, body }, req) => posts.updatePost(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'patch',
    path: '/posts/:id/versions/:versionId',
    summary: 'Edit one platform version (unlinks it from the master unless linked=true)',
    tags: ['Posts'],
    middleware: can('post:create'),
    params: VersionParams,
    body: VersionIn,
    response: PostOut,
    handler: async ({ params, body }, req) =>
      posts.updateVersion(ctx, actor(req), params.id, params.versionId, {
        ...body,
        ...(body.settings ? { settings: body.settings as Record<string, unknown> } : {}),
      }),
  });
  route(r, P, {
    method: 'post',
    path: '/posts/:id/preflight',
    summary: 'Run Preflight on every version',
    tags: ['Posts'],
    middleware: can('post:view'),
    params: Id,
    body: z.object({ runAt: z.coerce.date().optional() }),
    response: z.record(
      z.string(),
      z.object({
        platform: z.string(),
        ok: z.boolean(),
        issues: z.array(IssueOut),
        counts: z.object({ blocker: z.number(), warning: z.number(), tip: z.number() }),
      }),
    ),
    handler: async ({ params, body }, req) => posts.runPreflight(ctx, actor(req), params.id, body.runAt),
  });
  route(r, P, {
    method: 'post',
    path: '/posts/:id/versions/:versionId/fix',
    summary: 'Apply a one-click Preflight fix to a version',
    tags: ['Posts'],
    middleware: can('post:create'),
    params: VersionParams,
    body: z.object({ fix: FixId }),
    response: PostOut,
    handler: async ({ params, body }, req) =>
      posts.fixVersion(ctx, actor(req), params.id, params.versionId, body.fix),
  });
  route(r, P, {
    method: 'post',
    path: '/posts/:id/schedule',
    summary: 'Schedule (runAt in the future) or publish now; refused while any version has a blocker',
    tags: ['Posts'],
    middleware: can('post:publish'),
    params: Id,
    body: z.object({ runAt: z.coerce.date().optional(), timezone: z.string().max(60).optional() }),
    response: PostOut,
    handler: async ({ params, body }, req) => posts.schedule(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'post',
    path: '/posts/:id/unschedule',
    summary: 'Move a scheduled post back to draft',
    tags: ['Posts'],
    middleware: can('post:publish'),
    params: Id,
    response: PostOut,
    handler: async ({ params }, req) => posts.unschedule(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/posts/:id/versions/:versionId/retry',
    summary: 'Fix & retry a failed version now (new revision, new idempotency key)',
    tags: ['Posts'],
    middleware: can('post:publish'),
    params: VersionParams,
    response: PostOut,
    handler: async ({ params }, req) => posts.retryVersion(ctx, actor(req), params.id, params.versionId),
  });
  route(r, P, {
    method: 'post',
    path: '/posts/:id/versions/:versionId/resolve',
    summary: 'Resolve a held attempt: the person checked the account and says whether the post went out',
    tags: ['Posts'],
    middleware: can('post:publish'),
    params: VersionParams,
    body: z.object({
      wentOut: z.boolean(),
      url: z
        .url({ protocol: /^https$/ })
        .max(2048)
        .optional(),
    }),
    response: PostOut,
    handler: async ({ params, body }, req) =>
      posts.resolveHeld(ctx, actor(req), params.id, params.versionId, body),
  });
  route(r, P, {
    method: 'delete',
    path: '/posts/:id',
    summary: 'Delete an unpublished post',
    tags: ['Posts'],
    middleware: can('post:delete'),
    params: Id,
    handler: async ({ params }, req) => posts.deletePost(ctx, actor(req), params.id),
  });

  // ── Media picker and Dashboard ────────────────────────────────────────────────────────────────────────────────
  route(r, P, {
    method: 'get',
    path: '/media',
    summary: 'Clean (virus-scanned) media of the workspace for the Compose picker',
    tags: ['Media'],
    middleware: can('media:view'),
    response: z.array(MediaOut.extend({ source: z.string() })),
    handler: async (_i, req) => posts.listMedia(ctx, actor(req)),
  });
  route(r, P, {
    method: 'get',
    path: '/dashboard',
    summary: 'Today’s posts, failures needing action, channel health and 7-day counts',
    tags: ['Dashboard'],
    middleware: can('post:view'),
    response: z
      .object({
        kpis: z.object({
          scheduledToday: z.number(),
          scheduled: z.number(),
          published7d: z.number(),
          needsAction: z.number(),
          channelsNeedingAttention: z.number(),
          channels: z.number(),
        }),
        today: z.array(
          z.object({
            postId: z.string(),
            runAt: z.date(),
            title: z.string(),
            status: z.string(),
            platforms: z.array(StatusPair),
          }),
        ),
        failed: z.array(
          z.object({
            postId: z.string(),
            versionId: z.string(),
            platform: z.string(),
            channelName: z.string(),
            title: z.string(),
            error: z.record(z.string(), z.unknown()).nullable(),
            updatedAt: z.date(),
          }),
        ),
        channels: z.array(
          z.object({
            id: z.string(),
            platform: z.string(),
            name: z.string(),
            health: z.string(),
            healthDetail: z.string().nullable(),
            tokenExpiresAt: z.date().nullable(),
          }),
        ),
      })
      .openapi('Dashboard'),
    handler: async (_i, req) => posts.dashboard(ctx, actor(req)),
  });

  return r;
}
