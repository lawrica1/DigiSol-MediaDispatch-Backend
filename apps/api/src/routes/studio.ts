/**
 * Creative Studio, Video Studio, Media Library and Brand Kits (3.3). Workspace-scoped (X-Workspace-Id), RLS through
 * the services, permissions from the role matrix (design:*, media:*, brandkit:*, ai:use).
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { DesignDocument, LANGS } from '@md/creative-library';
import { AiImageRequest, Brief, ExportRequest, Script, VideoRequest, VideoSettings } from '@md/studio/plan';
import type { AppContext } from '../context.js';
import { authenticate, meta, requireMfa, requirePermission, tenantScope } from '../http/middleware/core.js';
import { route } from '../openapi/route.js';
import type { Actor } from '../services/channels.js';
import * as brand from '../services/brand.js';
import * as media from '../services/media.js';
import * as studio from '../services/studio.js';
import * as video from '../services/video.js';

const Id = z.object({ id: z.uuid() });
const Lang = z.enum(LANGS as unknown as ['en', 'fr', 'pcm']);
const TemplateCode = z.string().regex(/^TPL-[A-Z]{3}-A\d{1,2}-\d{3}$/);
const Hex = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const Bilingual = z.object({ en: z.string(), fr: z.string() });
const Check = z
  .object({
    rule: z.string(),
    status: z.string(),
    detail: Bilingual,
    blocks: z.boolean(),
    lang: z.string().optional(),
  })
  .openapi('BrandCheckItem');

const Media = z
  .object({
    id: z.string(),
    kind: z.string(),
    mime: z.string(),
    name: z.string(),
    bytes: z.number(),
    width: z.number().nullable(),
    height: z.number().nullable(),
    durationMs: z.number().nullable(),
    altText: z.string().nullable(),
    source: z.string(),
    aiGenerated: z.boolean(),
    c2pa: z.boolean(),
    isPlaceholder: z.boolean(),
    scanStatus: z.string(),
    scanDetail: z.string().nullable(),
    rights: z.object({
      consent: z.boolean().nullable(),
      holder: z.string().nullable(),
      source: z.string().nullable(),
      licence: z.string().nullable(),
      note: z.string().nullable(),
    }),
    rightsExpireAt: z.date().nullable(),
    expiring: z.boolean(),
    expired: z.boolean(),
    usable: z.boolean(),
    folderId: z.string().nullable(),
    designId: z.string().nullable(),
    tags: z.array(z.string()),
    url: z.string().nullable(),
    thumbUrl: z.string().nullable(),
    downloadUrl: z.string().nullable(),
    createdAt: z.date(),
    deletedAt: z.date().nullable(),
  })
  .openapi('MediaAsset');

const Design = z
  .object({
    id: z.string(),
    name: z.string(),
    templateCode: z.string().nullable(),
    format: z.string(),
    document: z.looseObject({}),
    version: z.number(),
    status: z.string(),
    campaign: z.string().nullable(),
    brandCheck: z.array(z.unknown()),
    createdAt: z.date(),
    updatedAt: z.date(),
  })
  .openapi('Design');

const TemplateSummary = z
  .object({
    id: z.string(),
    name: z.string(),
    unit: z.string(),
    act: z.string(),
    funnel: z.string(),
    offer: z.string(),
    langs: z.array(z.string()),
    formats: z.array(z.string()),
    thumbFormat: z.string(),
    headline: z.string(),
    kit: z.boolean(),
    version: z.string(),
  })
  .openapi('TemplateSummary');

const Render = z
  .object({
    id: z.string(),
    kind: z.string(),
    designId: z.string().nullable(),
    videoId: z.string().nullable(),
    status: z.string(),
    progress: z.number(),
    checks: z.array(z.unknown()),
    error: z.object({ code: z.string(), message: z.string() }).nullable(),
    outputs: z.array(
      z.looseObject({
        assetId: z.string(),
        name: z.string(),
        bytes: z.number(),
        ext: z.string(),
        preset: z.string().nullable(),
        url: z.string().nullable(),
        downloadUrl: z.string().nullable(),
        thumbUrl: z.string().nullable(),
        warning: z.string().nullable(),
      }),
    ),
    request: z.record(z.string(), z.unknown()),
    createdAt: z.date(),
    finishedAt: z.date().nullable(),
  })
  .openapi('RenderJob');

const Colour = z.object({
  name: z.string().trim().min(1).max(40),
  hex: Hex,
  role: z.enum(['primary', 'secondary', 'accent', 'text', 'background', 'neutral']),
});
const Font = z.object({
  family: z.string().trim().min(1).max(60),
  role: z.enum(['heading', 'body', 'accent']),
  weights: z.array(z.number().int().min(100).max(900)).max(9),
});
const Voice = z.object({
  tone: z.array(z.string().max(40)).max(10),
  doList: z.array(z.string().max(200)).max(20),
  dontList: z.array(z.string().max(200)).max(20),
  sample: z.string().max(1000),
});
const KitRules = z.object({
  logoMinPx: z.number().int().min(16).max(2000).optional(),
  clearSpace: z.number().min(0).max(5).optional(),
  photoStyle: z.string().max(500).optional(),
  notes: z.string().max(2000).optional(),
});
const KitIn = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  colours: z.array(Colour).max(24).optional(),
  fonts: z.array(Font).max(6).optional(),
  voice: Voice.optional(),
  rules: KitRules.optional(),
  bannedWords: z.array(z.string().max(60)).max(200).optional(),
});
const Kit = z
  .object({
    id: z.string(),
    name: z.string(),
    isDefault: z.boolean(),
    colours: z.array(Colour),
    pairs: z.array(
      z.object({ fg: z.string(), bg: z.string(), ratio: z.number(), aa: z.boolean(), aaLarge: z.boolean() }),
    ),
    fonts: z.array(Font),
    voice: Voice,
    rules: KitRules,
    bannedWords: z.array(z.string()),
    assets: z.array(
      z.object({
        id: z.string(),
        role: z.string(),
        minSizePx: z.number().nullable(),
        clearSpace: z.number().nullable(),
        media: Media.nullable(),
      }),
    ),
    hasLogo: z.boolean(),
    updatedAt: z.date(),
  })
  .openapi('BrandKit');

const Video = z
  .object({
    id: z.string(),
    name: z.string(),
    status: z.string(),
    brief: Brief,
    script: z.object({ scenes: z.array(z.looseObject({ id: z.string(), clipUrl: z.string().nullable() })) }),
    settings: VideoSettings,
    templateName: z.string(),
    langs: z.array(z.string()),
    estimate: z.looseObject({ total: z.object({ xaf: z.number(), credits: z.number() }) }),
    budget: z.looseObject({
      ok: z.boolean(),
      leftXaf: z.number(),
      budgetXaf: z.number(),
      spentXaf: z.number(),
    }),
    checks: z.array(Check),
    blocked: z.boolean(),
    spentXaf: z.number(),
    createdAt: z.date(),
    updatedAt: z.date(),
  })
  .openapi('VideoProject');

const JobStart = z.object({
  status: z.enum(['queued', 'blocked']),
  jobId: z.string().nullable(),
  checks: z.array(Check),
});

export function studioRouter(ctx: AppContext): Router {
  const r = Router();
  const P = '/api';
  const ws = [authenticate(ctx), requireMfa(), tenantScope(ctx)];
  const actor = (req: Request): Actor => ({
    userId: req.auth!.sub,
    tenantId: req.scope!.tenantId,
    workspaceId: req.scope!.workspaceId!,
    meta: meta(req),
  });
  const can = (p: Parameters<typeof requirePermission>[0]) => [
    ...ws,
    requirePermission(p, { workspace: true }),
  ];

  // ── Template library ──────────────────────────────────────────────────────────────────────────────────────────
  route(r, P, {
    method: 'get',
    path: '/studio/meta',
    summary:
      'Library facets for this workspace: units, activities, format families, offers, presets, campaign kits',
    tags: ['Creative Studio'],
    middleware: can('brandkit:view'),
    response: z.looseObject({ kind: z.string(), total: z.number() }),
    handler: async (_i, req) => studio.meta(ctx, actor(req)),
  });
  route(r, P, {
    method: 'get',
    path: '/studio/templates',
    summary: 'Template library (approved masters visible to this workspace), filtered',
    tags: ['Creative Studio'],
    middleware: can('brandkit:view'),
    query: z.object({
      unit: z.string().max(10).optional(),
      act: z.string().max(10).optional(),
      funnel: z.string().max(20).optional(),
      offer: z.string().max(120).optional(),
      family: z.string().max(20).optional(),
      lang: Lang.optional(),
      q: z.string().max(100).optional(),
      limit: z.coerce.number().int().min(1).max(240).default(48),
      offset: z.coerce.number().int().min(0).default(0),
    }),
    response: z.object({ total: z.number(), items: z.array(TemplateSummary) }),
    handler: async ({ query }, req) => studio.listTemplates(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'get',
    path: '/studio/templates/:code',
    summary: 'One master: copy in every approved language, formats, slots, locked parts, usage and approvals',
    tags: ['Creative Studio'],
    middleware: can('brandkit:view'),
    params: z.object({ code: TemplateCode }),
    response: TemplateSummary.extend({
      master: z.looseObject({}),
      formats: z.array(z.looseObject({})),
      activityName: z.string(),
      unitName: z.string(),
    }),
    handler: async ({ params }, req) => {
      const t = await studio.getTemplate(ctx, actor(req), params.code);
      return {
        ...t,
        master: t.master as unknown as Record<string, unknown>,
        formats: t.formats as unknown as Record<string, unknown>[],
      };
    },
  });
  route(r, P, {
    method: 'post',
    path: '/studio/kits/:kit/use',
    summary: 'Start a campaign from a kit: one design per template in its flights',
    tags: ['Creative Studio'],
    middleware: can('design:create'),
    params: z.object({ kit: z.string().regex(/^[A-Za-z0-9-]{2,40}$/) }),
    body: z.object({ campaign: z.string().trim().min(1).max(80), lang: Lang.default('en') }),
    response: z.object({
      campaign: z.string(),
      designs: z.array(z.object({ id: z.string(), name: z.string(), templateCode: z.string().nullable() })),
    }),
    status: 201,
    handler: async ({ params, body }, req) =>
      studio.useKit(ctx, actor(req), params.kit, body.campaign, body.lang),
  });

  // ── Designs ───────────────────────────────────────────────────────────────────────────────────────────────────
  route(r, P, {
    method: 'get',
    path: '/studio/designs',
    summary: 'Designs of the workspace, last edited first',
    tags: ['Creative Studio'],
    middleware: can('brandkit:view'),
    query: z.object({
      q: z.string().max(100).optional(),
      status: z.enum(['draft', 'exported']).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(60),
    }),
    response: z.array(Design),
    handler: async ({ query }, req) => studio.listDesigns(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'post',
    path: '/studio/designs',
    summary: 'New design from a template',
    tags: ['Creative Studio'],
    middleware: can('design:create'),
    body: z.object({
      templateCode: TemplateCode,
      name: z.string().trim().max(120).optional(),
      format: z.string().max(40).optional(),
      lang: Lang.optional(),
      variant: z.enum(['light', 'navy', 'kit-light', 'kit-dark']).optional(),
      ab: z.string().max(2).nullable().optional(),
      campaign: z.string().trim().max(80).optional(),
    }),
    response: Design,
    status: 201,
    handler: async ({ body }, req) => studio.createDesign(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'get',
    path: '/studio/designs/:id',
    summary: 'A design',
    tags: ['Creative Studio'],
    middleware: can('brandkit:view'),
    params: Id,
    response: Design,
    handler: async ({ params }, req) => studio.getDesign(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'put',
    path: '/studio/designs/:id',
    summary: 'Autosave (send the version you edited; a newer stored version returns 409)',
    tags: ['Creative Studio'],
    middleware: can('design:edit'),
    params: Id,
    body: z.object({
      version: z.number().int().min(1),
      document: DesignDocument.optional(),
      name: z.string().trim().min(1).max(120).optional(),
      campaign: z.string().trim().max(80).nullable().optional(),
    }),
    response: Design,
    handler: async ({ params, body }, req) => studio.saveDesign(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'post',
    path: '/studio/designs/:id/duplicate',
    summary: 'Copy a design',
    tags: ['Creative Studio'],
    middleware: can('design:create'),
    params: Id,
    response: Design,
    status: 201,
    handler: async ({ params }, req) => studio.duplicateDesign(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'delete',
    path: '/studio/designs/:id',
    summary: 'Delete a design (its exported files stay in the Media Library)',
    tags: ['Creative Studio'],
    middleware: can('design:edit'),
    params: Id,
    handler: async ({ params }, req) => studio.deleteDesign(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/studio/designs/:id/versions',
    summary: 'Saved versions (last 50)',
    tags: ['Creative Studio'],
    middleware: can('brandkit:view'),
    params: Id,
    response: z.array(
      z.object({ version: z.number(), createdAt: z.date(), createdBy: z.string().nullable() }),
    ),
    handler: async ({ params }, req) => studio.designVersions(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/studio/designs/:id/versions/:version/restore',
    summary: 'Restore a saved version (saved as a new version)',
    tags: ['Creative Studio'],
    middleware: can('design:edit'),
    params: z.object({ id: z.uuid(), version: z.coerce.number().int().min(1) }),
    response: Design,
    handler: async ({ params }, req) => studio.restoreVersion(ctx, actor(req), params.id, params.version),
  });
  route(r, P, {
    method: 'post',
    path: '/studio/designs/:id/check',
    summary:
      'Brand Check on the design data (lexicon, data fields, photos, consent, rights, logo) per language',
    tags: ['Creative Studio'],
    middleware: can('brandkit:view'),
    params: Id,
    body: z.object({ langs: z.array(Lang).max(3).optional() }),
    response: z.object({
      checks: z.array(Check),
      byLang: z.array(z.object({ lang: z.string(), checks: z.array(Check) })),
      blocked: z.boolean(),
      logoUrl: z.string().nullable(),
    }),
    handler: async ({ params, body }, req) => studio.brandCheck(ctx, actor(req), params.id, body.langs),
  });
  route(r, P, {
    method: 'post',
    path: '/studio/designs/:id/export',
    summary:
      'Export & Resize: sizes x languages x presets (Standard, Lite, Ultra-lite), optional low-bandwidth pack',
    tags: ['Creative Studio'],
    middleware: can('design:edit'),
    params: Id,
    body: ExportRequest,
    response: JobStart,
    status: 202,
    handler: async ({ params, body }, req) => studio.startExport(ctx, actor(req), params.id, body),
  });

  // ── Renders and AI images ─────────────────────────────────────────────────────────────────────────────────────
  route(r, P, {
    method: 'get',
    path: '/studio/renders',
    summary: 'Exports, AI images and video renders, newest first',
    tags: ['Creative Studio'],
    middleware: can('brandkit:view'),
    query: z.object({
      designId: z.uuid().optional(),
      videoId: z.uuid().optional(),
      kind: z.enum(['design', 'video', 'ai_image']).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(30),
    }),
    response: z.array(
      z.object({
        id: z.string(),
        kind: z.string(),
        designId: z.string().nullable(),
        videoId: z.string().nullable(),
        status: z.string(),
        progress: z.number(),
        outputs: z.number(),
        createdAt: z.date(),
        finishedAt: z.date().nullable(),
      }),
    ),
    handler: async ({ query }, req) => studio.listRenders(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'get',
    path: '/studio/renders/:id',
    summary: 'One render job with its files',
    tags: ['Creative Studio'],
    middleware: can('brandkit:view'),
    params: Id,
    response: Render,
    handler: async ({ params }, req) => studio.getRender(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/studio/ai/images/estimate',
    summary: 'Price of AI images and what is left of this month’s budget',
    tags: ['Creative Studio'],
    middleware: can('ai:use'),
    body: AiImageRequest.pick({ provider: true, count: true }),
    response: z.looseObject({
      xaf: z.number(),
      credits: z.number(),
      budget: z.looseObject({ ok: z.boolean(), leftXaf: z.number() }),
    }),
    handler: async ({ body }, req) => studio.estimateImages(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'post',
    path: '/studio/ai/images',
    summary: 'Generate AI images (labelled, Content Credentials, charged to the budget)',
    tags: ['Creative Studio'],
    middleware: can('ai:use'),
    body: AiImageRequest,
    response: z.object({ jobId: z.string(), xaf: z.number(), credits: z.number() }),
    status: 202,
    handler: async ({ body }, req) => studio.generateImages(ctx, actor(req), body),
  });

  // ── Media Library ─────────────────────────────────────────────────────────────────────────────────────────────
  route(r, P, {
    method: 'post',
    path: '/media/uploads',
    summary: 'Start an upload: returns a presigned PUT (15 minutes) for the exact type and size',
    tags: ['Media Library'],
    middleware: can('media:upload'),
    body: z.object({
      name: z.string().trim().min(1).max(255),
      mime: z.string().max(100),
      bytes: z.number().int().min(1),
      folderId: z.uuid().optional(),
    }),
    response: z.object({
      id: z.string(),
      uploadUrl: z.string(),
      method: z.literal('PUT'),
      headers: z.record(z.string(), z.string()),
    }),
    status: 201,
    handler: async ({ body }, req) => media.startUpload(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'post',
    path: '/media/uploads/:id/complete',
    summary: 'The file is uploaded: queue the virus scan and processing',
    tags: ['Media Library'],
    middleware: can('media:upload'),
    params: Id,
    response: z.object({ id: z.string(), scanStatus: z.literal('pending') }),
    status: 202,
    handler: async ({ params }, req) => media.completeUpload(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/media/library',
    summary:
      'Media Library: views all, images, videos, audio, documents, brand, ai, expiring, pending, trash',
    tags: ['Media Library'],
    middleware: can('media:view'),
    query: z.object({
      view: z.enum(media.VIEWS).default('all'),
      folderId: z.uuid().optional(),
      q: z.string().max(100).optional(),
      tag: z.string().max(60).optional(),
      cursor: z.uuid().optional(),
      limit: z.coerce.number().int().min(1).max(100).default(48),
    }),
    response: z.object({
      items: z.array(Media),
      nextCursor: z.string().nullable(),
      counts: z.record(z.string(), z.number()),
    }),
    handler: async ({ query }, req) => media.listMedia(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'get',
    path: '/media/library/:id',
    summary: 'One file with rights, consent and links',
    tags: ['Media Library'],
    middleware: can('media:view'),
    params: Id,
    response: Media,
    handler: async ({ params }, req) => media.getMedia(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'patch',
    path: '/media/library/:id',
    summary: 'Alt text, usage rights and consent, rights expiry, folder, tags',
    tags: ['Media Library'],
    middleware: can('media:upload'),
    params: Id,
    body: z.object({
      altText: z.string().max(1000).nullable().optional(),
      rights: z
        .object({
          consent: z.boolean().nullable().optional(),
          holder: z.string().max(200).nullable().optional(),
          source: z.string().max(200).nullable().optional(),
          licence: z.string().max(200).nullable().optional(),
          note: z.string().max(1000).nullable().optional(),
        })
        .optional(),
      rightsExpireAt: z.coerce.date().nullable().optional(),
      folderId: z.uuid().nullable().optional(),
      tags: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
    }),
    response: Media,
    handler: async ({ params, body }, req) => media.patchMedia(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'post',
    path: '/media/library/:id/trash',
    summary: 'Move to the trash (emptied after 30 days)',
    tags: ['Media Library'],
    middleware: can('media:delete'),
    params: Id,
    handler: async ({ params }, req) => media.trashMedia(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/media/library/:id/restore',
    summary: 'Restore from the trash',
    tags: ['Media Library'],
    middleware: can('media:delete'),
    params: Id,
    handler: async ({ params }, req) => media.trashMedia(ctx, actor(req), params.id, true),
  });
  route(r, P, {
    method: 'delete',
    path: '/media/library/:id',
    summary: 'Delete a trashed file now',
    tags: ['Media Library'],
    middleware: can('media:delete'),
    params: Id,
    handler: async ({ params }, req) => media.purgeMedia(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/media/folders',
    summary: 'Folders (campaign folders are made by exports)',
    tags: ['Media Library'],
    middleware: can('media:view'),
    response: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        parentId: z.string().nullable(),
        count: z.number(),
        createdAt: z.date(),
      }),
    ),
    handler: async (_i, req) => media.listFolders(ctx, actor(req)),
  });
  route(r, P, {
    method: 'post',
    path: '/media/folders',
    summary: 'New folder',
    tags: ['Media Library'],
    middleware: can('media:upload'),
    body: z.object({ name: z.string().trim().min(1).max(120), parentId: z.uuid().nullable().optional() }),
    response: z.object({ id: z.string(), name: z.string() }),
    status: 201,
    handler: async ({ body }, req) => media.saveFolder(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'put',
    path: '/media/folders/:id',
    summary: 'Rename a folder',
    tags: ['Media Library'],
    middleware: can('media:upload'),
    params: Id,
    body: z.object({ name: z.string().trim().min(1).max(120) }),
    response: z.object({ id: z.string(), name: z.string() }),
    handler: async ({ params, body }, req) => media.saveFolder(ctx, actor(req), body, params.id),
  });
  route(r, P, {
    method: 'delete',
    path: '/media/folders/:id',
    summary: 'Remove a folder (its files move to the top level)',
    tags: ['Media Library'],
    middleware: can('media:delete'),
    params: Id,
    handler: async ({ params }, req) => media.deleteFolder(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/media/tags',
    summary: 'Tags in use',
    tags: ['Media Library'],
    middleware: can('media:view'),
    response: z.array(z.object({ name: z.string(), count: z.number() })),
    handler: async (_i, req) => media.listTags(ctx, actor(req)),
  });

  // ── Brand Kits ────────────────────────────────────────────────────────────────────────────────────────────────
  route(r, P, {
    method: 'get',
    path: '/brand-kits',
    summary: 'Brand kits of the workspace (default first)',
    tags: ['Brand Kits'],
    middleware: can('brandkit:view'),
    response: z.array(Kit),
    handler: async (_i, req) => brand.listKits(ctx, actor(req)),
  });
  route(r, P, {
    method: 'post',
    path: '/brand-kits',
    summary: 'New brand kit (the first one becomes the default)',
    tags: ['Brand Kits'],
    middleware: can('brandkit:manage'),
    body: KitIn.extend({ name: z.string().trim().min(1).max(80) }),
    response: Kit,
    status: 201,
    handler: async ({ body }, req) => brand.createKit(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'get',
    path: '/brand-kits/:id',
    summary: 'A brand kit with its colour pairs and files',
    tags: ['Brand Kits'],
    middleware: can('brandkit:view'),
    params: Id,
    response: Kit,
    handler: async ({ params }, req) => brand.getKit(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'patch',
    path: '/brand-kits/:id',
    summary: 'Edit colours, fonts, voice, rules or banned words',
    tags: ['Brand Kits'],
    middleware: can('brandkit:manage'),
    params: Id,
    body: KitIn,
    response: Kit,
    handler: async ({ params, body }, req) => brand.updateKit(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'post',
    path: '/brand-kits/:id/default',
    summary: 'Make this the workspace’s default kit (used by Brand Check and Ad Studio templates)',
    tags: ['Brand Kits'],
    middleware: can('brandkit:manage'),
    params: Id,
    handler: async ({ params }, req) => brand.setDefaultKit(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'delete',
    path: '/brand-kits/:id',
    summary: 'Delete a brand kit',
    tags: ['Brand Kits'],
    middleware: can('brandkit:manage'),
    params: Id,
    handler: async ({ params }, req) => brand.deleteKit(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/brand-kits/:id/assets',
    summary: 'Add a logo, icon, pattern or photo from the Media Library',
    tags: ['Brand Kits'],
    middleware: can('brandkit:manage'),
    params: Id,
    body: z.object({
      mediaAssetId: z.uuid(),
      role: z.enum(brand.ASSET_ROLES),
      minSizePx: z.number().int().min(16).max(4000).optional(),
      clearSpace: z.number().min(0).max(5).optional(),
    }),
    response: Kit,
    status: 201,
    handler: async ({ params, body }, req) => brand.addKitAsset(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'delete',
    path: '/brand-kits/:id/assets/:assetId',
    summary: 'Remove a file from the kit (the file stays in the Media Library)',
    tags: ['Brand Kits'],
    middleware: can('brandkit:manage'),
    params: z.object({ id: z.uuid(), assetId: z.uuid() }),
    response: Kit,
    handler: async ({ params }, req) => brand.removeKitAsset(ctx, actor(req), params.id, params.assetId),
  });

  // ── Video Studio ──────────────────────────────────────────────────────────────────────────────────────────────
  route(r, P, {
    method: 'get',
    path: '/video/providers',
    summary: 'Scene and voice providers with prices and availability',
    tags: ['Video Studio'],
    middleware: can('brandkit:view'),
    response: z.object({
      scenes: z.array(z.looseObject({ id: z.string() })),
      voices: z.array(z.looseObject({ id: z.string() })),
    }),
    handler: async () => {
      const p = video.providers();
      return { scenes: p.scenes.map((x) => ({ ...x })), voices: p.voices.map((x) => ({ ...x })) };
    },
  });
  route(r, P, {
    method: 'get',
    path: '/video/projects',
    summary: 'Video projects',
    tags: ['Video Studio'],
    middleware: can('brandkit:view'),
    response: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        status: z.string(),
        templateCode: z.string().nullable(),
        aspect: z.string().nullable(),
        seconds: z.number(),
        spentXaf: z.number(),
        updatedAt: z.date(),
      }),
    ),
    handler: async (_i, req) => video.listVideos(ctx, actor(req)),
  });
  route(r, P, {
    method: 'post',
    path: '/video/projects',
    summary: 'New video from a template brief (storyboard from the approved copy)',
    tags: ['Video Studio'],
    middleware: can('design:create'),
    body: z.object({
      name: z.string().trim().min(1).max(120),
      brief: Brief,
      settings: VideoSettings.partial().optional(),
    }),
    response: Video,
    status: 201,
    handler: async ({ body }, req) => video.createVideo(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'get',
    path: '/video/projects/:id',
    summary: 'A video project with estimate, budget and Brand & Compliance Check',
    tags: ['Video Studio'],
    middleware: can('brandkit:view'),
    params: Id,
    response: Video,
    handler: async ({ params }, req) => video.getVideo(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'patch',
    path: '/video/projects/:id',
    summary: 'Edit the brief, script (scenes), settings, or rebuild the storyboard',
    tags: ['Video Studio'],
    middleware: can('design:edit'),
    params: Id,
    body: z.object({
      name: z.string().trim().min(1).max(120).optional(),
      brief: Brief.optional(),
      script: Script.optional(),
      settings: VideoSettings.optional(),
      restoryboard: z.boolean().optional(),
    }),
    response: Video,
    handler: async ({ params, body }, req) => video.updateVideo(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'delete',
    path: '/video/projects/:id',
    summary: 'Delete a video project (rendered files stay in the Media Library)',
    tags: ['Video Studio'],
    middleware: can('design:edit'),
    params: Id,
    handler: async ({ params }, req) => video.deleteVideo(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/video/projects/:id/jobs',
    summary: 'Generate scene previews, or render the final video in the chosen presets',
    tags: ['Video Studio'],
    middleware: can('design:edit'),
    params: Id,
    body: VideoRequest,
    response: JobStart,
    status: 202,
    handler: async ({ params, body }, req) => video.startVideoJob(ctx, actor(req), params.id, body),
  });

  return r;
}
