/**
 * Money, messaging, AI and discoverability (3.5): Billing (organisation level), Audience & Geo with contact lists and
 * SMS, AI Hub and SEO & Discoverability (workspace level, X-Workspace-Id). Provider callbacks are in webhooks.ts.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { LANGUAGES } from '@md/ai-gateway';
import { CREDIT_KINDS } from '@md/payments';
import type { AppContext } from '../context.js';
import { authenticate, meta, requireMfa, requirePermission, tenantScope } from '../http/middleware/core.js';
import { route } from '../openapi/route.js';
import type { EActor } from '../services/engage-common.js';
import * as ai from '../services/ai.js';
import * as billing from '../services/billing.js';
import * as geo from '../services/geo.js';
import * as seo from '../services/seo.js';

const Id = z.object({ id: z.uuid() });
const Any = z.looseObject({});
const List = z.array(Any);
const Created = z.object({ id: z.string() });
const Text = (max: number) => z.string().trim().min(1).max(max);
const Lang = z.enum(LANGUAGES);
const Locale = z.enum(['fr', 'en']);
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
  'sms',
]);
const Region = z.string().max(40);
const Day = z.iso.date();

const LocationBody = z.object({
  name: Text(120),
  kind: z.enum(['branch', 'store', 'venue', 'office']),
  address: Text(300),
  city: z.string().trim().max(80).optional(),
  region: Region.optional(),
  lat: z.number().min(-90).max(90).nullable().optional(),
  lng: z.number().min(-180).max(180).nullable().optional(),
  phone: z.string().max(30).optional(),
  hours: z.record(z.string().max(20), z.string().max(40)).optional(),
  public: z.boolean().optional(),
});
const PromptBody = z.object({
  title: Text(120),
  capability: z.enum(['copywriter', 'hashtags', 'translate', 'image', 'voice']),
  body: Text(4000),
  language: Lang,
  platform: z.string().max(30).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(30)).max(10).default([]),
  shared: z.boolean().default(false),
});
const Listing = z.object({
  source: Text(60),
  name: Text(160),
  address: z.string().max(300),
  phone: z.string().max(30),
  hours: z.string().max(200).optional(),
  website: z.string().max(300).optional(),
});

export function growthRouter(ctx: AppContext): Router {
  const r = Router();
  const P = '/api';
  const base = [authenticate(ctx), requireMfa(), tenantScope(ctx)];
  const actor = (req: Request): EActor => ({
    userId: req.auth!.sub,
    tenantId: req.scope!.tenantId,
    workspaceId: req.scope!.workspaceId ?? '',
    roles: req.scope!.roles,
    keyScopes: req.scope!.keyScopes,
    keyOnly: req.scope!.keyOnly,
    meta: meta(req),
  });
  const org = (p: Parameters<typeof requirePermission>[0]) => [...base, requirePermission(p)];
  const ws = (p: Parameters<typeof requirePermission>[0]) => [
    ...base,
    requirePermission(p, { workspace: true }),
  ];

  // ── Billing ──────────────────────────────────────────────────────────────────────────────────────────────────
  const B = ['Billing'];
  route(r, P, {
    method: 'get',
    path: '/billing/overview',
    summary: 'Plan, usage against limits and credit balances',
    tags: B,
    middleware: org('billing:view'),
    response: Any,
    handler: async (_i, req) => billing.overview(ctx, actor(req)),
  });
  route(r, P, {
    method: 'get',
    path: '/billing/packs',
    summary: 'Credit packs with prices including tax (sample prices are marked)',
    tags: B,
    middleware: org('billing:view'),
    response: List,
    handler: async (_i, req) => billing.listPacks(ctx, actor(req)),
  });
  route(r, P, {
    method: 'post',
    path: '/billing/checkout',
    summary:
      'Buy a credit pack (mobile money push or a hosted card page). Idempotent per Idempotency-Key header',
    tags: B,
    middleware: org('billing:manage'),
    body: z.object({
      packCode: Text(40),
      method: z.enum(['mtn_momo', 'orange_money', 'card']),
      phone: z.string().max(30).optional(),
      savedMethodId: z.uuid().optional(),
      locale: Locale.optional(),
    }),
    response: Any,
    status: 201,
    handler: async ({ body }, req) => {
      await ctx.limiter.hit('billing:checkout', req.auth!.sub);
      return billing.checkout(ctx, actor(req), req.get('idempotency-key') ?? '', body);
    },
  });
  route(r, P, {
    method: 'get',
    path: '/billing/payments',
    summary: 'Payment history',
    tags: B,
    middleware: org('billing:view'),
    query: z.object({
      status: z.enum(['initiated', 'pending', 'succeeded', 'failed', 'expired', 'refunded']).optional(),
    }),
    response: List,
    handler: async ({ query }, req) => billing.listPayments(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'get',
    path: '/billing/payments/:id',
    summary: 'One payment with its events',
    tags: B,
    middleware: org('billing:view'),
    params: Id,
    response: Any,
    handler: async ({ params }, req) => billing.getPayment(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/billing/payments/:id/refresh',
    summary: 'Ask the provider for the latest status of an open payment',
    tags: B,
    middleware: org('billing:view'),
    params: Id,
    response: Any,
    handler: async ({ params }, req) => billing.getPayment(ctx, actor(req), params.id, true),
  });
  route(r, P, {
    method: 'get',
    path: '/billing/sandbox/:ref',
    summary: 'Sandbox checkout page data (sandbox mode only)',
    tags: B,
    middleware: org('billing:manage'),
    params: z.object({ ref: z.string().regex(/^[A-Za-z0-9_-]{6,80}$/) }),
    response: Any,
    handler: async ({ params }, req) => billing.sandboxRecord(ctx, actor(req), params.ref),
  });
  route(r, P, {
    method: 'post',
    path: '/billing/sandbox/:ref',
    summary: 'Pay or decline on the sandbox checkout page (sandbox mode only)',
    tags: B,
    middleware: org('billing:manage'),
    params: z.object({ ref: z.string().regex(/^[A-Za-z0-9_-]{6,80}$/) }),
    body: z.object({ pay: z.boolean() }),
    response: Any,
    handler: async ({ params, body }, req) => billing.sandboxPay(ctx, actor(req), params.ref, body.pay),
  });
  route(r, P, {
    method: 'get',
    path: '/billing/payment-methods',
    summary: 'Saved mobile money numbers and available methods',
    tags: B,
    middleware: org('billing:view'),
    response: Any,
    handler: async (_i, req) => billing.listMethods(ctx, actor(req)),
  });
  route(r, P, {
    method: 'post',
    path: '/billing/payment-methods',
    summary: 'Save a mobile money number',
    tags: B,
    middleware: org('billing:manage'),
    body: z.object({ label: Text(60), phone: z.string().max(30), isDefault: z.boolean().optional() }),
    response: Created,
    status: 201,
    handler: async ({ body }, req) => billing.addMethod(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'post',
    path: '/billing/payment-methods/:id/default',
    summary: 'Make a saved number the default',
    tags: B,
    middleware: org('billing:manage'),
    params: Id,
    handler: async ({ params }, req) => billing.setDefaultMethod(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'delete',
    path: '/billing/payment-methods/:id',
    summary: 'Remove a saved number',
    tags: B,
    middleware: org('billing:manage'),
    params: Id,
    handler: async ({ params }, req) => billing.removeMethod(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/billing/profile',
    summary: 'Billing details printed on invoices',
    tags: B,
    middleware: org('billing:view'),
    response: Any,
    handler: async (_i, req) => billing.getProfile(ctx, actor(req)),
  });
  route(r, P, {
    method: 'put',
    path: '/billing/profile',
    summary: 'Update billing details',
    tags: B,
    middleware: org('billing:manage'),
    body: z.object({
      legalName: Text(160),
      address: z.string().max(300).optional(),
      email: z.union([z.email(), z.literal('')]).optional(),
      taxId: z.string().max(40).optional(),
      locale: Locale,
      lowBalanceAlerts: z.boolean(),
    }),
    response: Any,
    handler: async ({ body }, req) => billing.putProfile(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'get',
    path: '/billing/invoices',
    summary: 'Invoices and receipts',
    tags: B,
    middleware: org('billing:view'),
    response: List,
    handler: async (_i, req) => billing.listInvoices(ctx, actor(req)),
  });
  route(r, P, {
    method: 'get',
    path: '/billing/invoices/:id/pdf',
    summary: 'A 5-minute download link for the invoice PDF (made on first request)',
    tags: B,
    middleware: org('billing:view'),
    params: Id,
    response: Any,
    handler: async ({ params }, req) => billing.invoicePdf(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/billing/credits',
    summary: 'Credit balances and ledger',
    tags: B,
    middleware: org('billing:view'),
    query: z.object({ kind: z.enum(CREDIT_KINDS).optional() }),
    response: Any,
    handler: async ({ query }, req) => billing.credits(ctx, actor(req), query),
  });

  // ── Audience & Geo ───────────────────────────────────────────────────────────────────────────────────────────
  const G = ['Audience & Geo'];
  route(r, P, {
    method: 'get',
    path: '/geo/config',
    summary: 'Map settings (browser key, regions)',
    tags: G,
    middleware: ws('contact:view'),
    response: Any,
    handler: async () => geo.mapConfig(ctx),
  });
  route(r, P, {
    method: 'post',
    path: '/geo/geocode',
    summary: 'Find the map position of an address',
    tags: G,
    middleware: ws('contact:manage'),
    body: z.object({ address: Text(300) }),
    response: Any,
    handler: async ({ body }, req) => geo.geocode(ctx, actor(req), body.address),
  });
  route(r, P, {
    method: 'get',
    path: '/geo/locations',
    summary: 'Places of this workspace',
    tags: G,
    middleware: ws('contact:view'),
    response: List,
    handler: async (_i, req) => geo.listLocations(ctx, actor(req)),
  });
  route(r, P, {
    method: 'post',
    path: '/geo/locations',
    summary: 'Add a place',
    tags: G,
    middleware: ws('contact:manage'),
    body: LocationBody,
    response: Any,
    status: 201,
    handler: async ({ body }, req) => geo.createLocation(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'put',
    path: '/geo/locations/:id',
    summary: 'Update a place',
    tags: G,
    middleware: ws('contact:manage'),
    params: Id,
    body: LocationBody,
    response: Any,
    handler: async ({ params, body }, req) => geo.updateLocation(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'delete',
    path: '/geo/locations/:id',
    summary: 'Remove a place (its post tags are cleared)',
    tags: G,
    middleware: ws('contact:manage'),
    params: Id,
    handler: async ({ params }, req) => geo.deleteLocation(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/geo/posts',
    summary: 'Recent posts and their place tags',
    tags: G,
    middleware: ws('contact:view'),
    response: List,
    handler: async (_i, req) => geo.taggablePosts(ctx, actor(req)),
  });
  route(r, P, {
    method: 'put',
    path: '/geo/posts/:id/location',
    summary: 'Tag a post with a place (or clear it)',
    tags: G,
    middleware: ws('post:create'),
    params: Id,
    body: z.object({ locationId: z.uuid().nullable() }),
    handler: async ({ params, body }, req) => geo.tagPost(ctx, actor(req), params.id, body.locationId),
  });
  route(r, P, {
    method: 'get',
    path: '/geo/campaign-targets',
    summary: 'Campaigns and their geographic targets',
    tags: G,
    middleware: ws('contact:view'),
    response: List,
    handler: async (_i, req) => geo.campaignTargets(ctx, actor(req)),
  });
  route(r, P, {
    method: 'put',
    path: '/geo/campaign-targets/:id',
    summary: 'Set where a campaign is aimed',
    tags: G,
    middleware: ws('campaign:manage'),
    params: Id,
    body: z.object({
      regions: z.array(Region).max(10),
      cities: z.array(z.string().trim().min(1).max(80)).max(30),
      locationId: z.uuid().nullable().optional(),
      radiusKm: z.number().int().min(1).max(500).nullable().optional(),
      languages: z.array(Locale).max(2),
    }),
    handler: async ({ params, body }, req) => geo.setCampaignTarget(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'get',
    path: '/geo/heatmap',
    summary: 'Contacts, consent and SMS delivery by region',
    tags: G,
    middleware: ws('contact:view'),
    query: z.object({ days: z.coerce.number().int().min(7).max(365).default(90) }),
    response: Any,
    handler: async ({ query }, req) => geo.heatmap(ctx, actor(req), query.days),
  });
  route(r, P, {
    method: 'get',
    path: '/contacts/lists',
    summary: 'Contact lists with member and consent counts',
    tags: G,
    middleware: ws('contact:view'),
    response: List,
    handler: async (_i, req) => geo.lists(ctx, actor(req)),
  });
  route(r, P, {
    method: 'post',
    path: '/contacts/lists',
    summary: 'Create a contact list',
    tags: G,
    middleware: ws('contact:manage'),
    body: z.object({ name: Text(120) }),
    response: Created,
    status: 201,
    handler: async ({ body }, req) => geo.createList(ctx, actor(req), body.name),
  });
  route(r, P, {
    method: 'get',
    path: '/contacts/lists/:id/members',
    summary: 'Members of a list (numbers masked)',
    tags: G,
    middleware: ws('contact:view'),
    params: Id,
    response: List,
    handler: async ({ params }, req) => geo.listMembers(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/contacts',
    summary: 'Add or update a contact, with SMS consent evidence',
    tags: G,
    middleware: ws('contact:manage'),
    body: z.object({
      name: z.string().trim().max(120).optional(),
      phone: z.string().max(30),
      locale: Locale,
      region: Region.optional(),
      listId: z.uuid().optional(),
      smsConsent: z
        .object({
          source: Text(80),
          note: z.string().max(300).optional(),
          capturedAt: z.iso.datetime().optional(),
        })
        .optional(),
    }),
    response: Created,
    status: 201,
    handler: async ({ body }, req) => geo.addContact(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'post',
    path: '/contacts/:id/sms-opt-out',
    summary: 'Record that a person asked not to receive SMS',
    tags: G,
    middleware: ws('contact:manage'),
    params: Id,
    handler: async ({ params }, req) => geo.revokeSms(ctx, actor(req), params.id),
  });
  const SmsBody = z.object({ listId: z.uuid(), body: Text(918), locale: Locale });
  route(r, P, {
    method: 'post',
    path: '/sms/quote',
    summary: 'Who would get this SMS, segments and credits',
    tags: G,
    middleware: ws('contact:view'),
    body: SmsBody,
    response: Any,
    handler: async ({ body }, req) => geo.smsQuote(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'post',
    path: '/sms/broadcasts',
    summary: 'Send an SMS to a contact list (consented contacts only; quiet hours respected)',
    tags: G,
    middleware: ws('contact:manage'),
    body: SmsBody.extend({ scheduledFor: z.iso.datetime().optional() }),
    response: Any,
    status: 201,
    handler: async ({ body }, req) => {
      await ctx.limiter.hit('sms:broadcast', req.auth!.sub);
      return geo.createBroadcast(ctx, actor(req), body);
    },
  });
  route(r, P, {
    method: 'get',
    path: '/sms/broadcasts',
    summary: 'SMS broadcasts',
    tags: G,
    middleware: ws('contact:view'),
    response: List,
    handler: async (_i, req) => geo.listBroadcasts(ctx, actor(req)),
  });
  route(r, P, {
    method: 'get',
    path: '/sms/broadcasts/:id',
    summary: 'One broadcast with each message',
    tags: G,
    middleware: ws('contact:view'),
    params: Id,
    response: Any,
    handler: async ({ params }, req) => geo.getBroadcast(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/sms/broadcasts/:id/cancel',
    summary: 'Stop what has not been sent (credits returned)',
    tags: G,
    middleware: ws('contact:manage'),
    params: Id,
    handler: async ({ params }, req) => geo.cancelBroadcast(ctx, actor(req), params.id),
  });

  // ── AI Hub ───────────────────────────────────────────────────────────────────────────────────────────────────
  const A = ['AI Hub'];
  route(r, P, {
    method: 'post',
    path: '/ai/copywriter',
    summary: 'Post variants in the brand voice',
    tags: A,
    middleware: ws('ai:use'),
    body: z.object({
      brief: Text(4000),
      platform: Platform,
      language: Lang,
      count: z.number().int().min(1).max(5),
      goal: z.string().max(200).optional(),
    }),
    response: Any,
    handler: async ({ body }, req) => ai.copywriter(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'post',
    path: '/ai/hashtags',
    summary: 'Caption and hashtags tuned for discovery',
    tags: A,
    middleware: ws('ai:use'),
    body: z.object({ caption: Text(3000), platform: Platform, language: Lang }),
    response: Any,
    handler: async ({ body }, req) => ai.hashtags(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'post',
    path: '/ai/translate',
    summary: 'Translate between English, French and Cameroonian Pidgin',
    tags: A,
    middleware: ws('ai:use'),
    body: z.object({ text: Text(5000), to: Lang, from: Lang.optional() }),
    response: Any,
    handler: async ({ body }, req) => ai.translate(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'post',
    path: '/ai/quote',
    summary: 'Credits a request will cost',
    tags: A,
    middleware: ws('ai:use'),
    body: z.object({ capability: z.enum(['copywriter', 'hashtags', 'translate']), input: z.looseObject({}) }),
    response: Any,
    handler: async ({ body }, req) => ai.quote(ctx, actor(req), body.capability, body.input),
  });
  route(r, P, {
    method: 'get',
    path: '/ai/voices',
    summary: 'Voices available for voice-overs',
    tags: A,
    middleware: ws('ai:use'),
    response: List,
    handler: async () => ai.voices(ctx),
  });
  route(r, P, {
    method: 'post',
    path: '/ai/voice-over',
    summary: 'Make a voice-over file (render job)',
    tags: A,
    middleware: ws('ai:use'),
    body: z.looseObject({}),
    response: z.object({ jobId: z.string() }),
    status: 202,
    handler: async ({ body }, req) => ai.voiceOver(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'get',
    path: '/ai/usage',
    summary: 'Requests, credits and provider keys',
    tags: A,
    middleware: ws('ai:use'),
    query: z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }),
    response: Any,
    handler: async ({ query }, req) => ai.usage(ctx, actor(req), query.days),
  });
  route(r, P, {
    method: 'get',
    path: '/ai/requests',
    summary: 'Recent AI requests in this workspace',
    tags: A,
    middleware: ws('ai:use'),
    response: List,
    handler: async (_i, req) => ai.history(ctx, actor(req)),
  });
  route(r, P, {
    method: 'post',
    path: '/ai/keys',
    summary: 'Store the organisation’s own Claude key (sealed; no credits are charged while it is used)',
    tags: A,
    middleware: org('ai:keys_manage'),
    body: z.object({ provider: z.literal('claude'), key: z.string().min(20).max(300) }),
    response: z.object({ id: z.string(), last4: z.string() }),
    status: 201,
    handler: async ({ body }, req) => ai.saveKey(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'delete',
    path: '/ai/keys/:id',
    summary: 'Revoke a stored provider key',
    tags: A,
    middleware: org('ai:keys_manage'),
    params: Id,
    handler: async ({ params }, req) => ai.revokeKey(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/ai/prompts',
    summary: 'Prompt Library',
    tags: A,
    middleware: ws('ai:use'),
    query: z.object({ capability: z.string().max(20).optional() }),
    response: List,
    handler: async ({ query }, req) => ai.prompts(ctx, actor(req), query),
  });
  route(r, P, {
    method: 'post',
    path: '/ai/prompts',
    summary: 'Save a prompt',
    tags: A,
    middleware: ws('ai:use'),
    body: PromptBody,
    response: Created,
    status: 201,
    handler: async ({ body }, req) => ai.savePrompt(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'put',
    path: '/ai/prompts/:id',
    summary: 'Update a prompt',
    tags: A,
    middleware: ws('ai:use'),
    params: Id,
    body: PromptBody,
    response: Created,
    handler: async ({ params, body }, req) => ai.savePrompt(ctx, actor(req), body, params.id),
  });
  route(r, P, {
    method: 'delete',
    path: '/ai/prompts/:id',
    summary: 'Delete a prompt',
    tags: A,
    middleware: ws('ai:use'),
    params: Id,
    handler: async ({ params }, req) => ai.deletePrompt(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/ai/prompts/:id/use',
    summary: 'Count a use of a prompt',
    tags: A,
    middleware: ws('ai:use'),
    params: Id,
    handler: async ({ params }, req) => ai.usePrompt(ctx, actor(req), params.id),
  });

  // ── SEO & Discoverability ────────────────────────────────────────────────────────────────────────────────────
  const S = ['SEO & Discoverability'];
  const SiteQ = z.object({ siteId: z.uuid() });
  route(r, P, {
    method: 'get',
    path: '/seo/sites',
    summary: 'Websites followed in this workspace',
    tags: S,
    middleware: ws('seo:view'),
    response: List,
    handler: async (_i, req) => seo.sites(ctx, actor(req)),
  });
  route(r, P, {
    method: 'post',
    path: '/seo/sites',
    summary: 'Follow a website (public addresses only)',
    tags: S,
    middleware: ws('seo:manage'),
    body: z.object({
      url: z.url().max(300),
      brand: Text(120),
      competitors: z.array(z.string().trim().min(1).max(120)).max(10).default([]),
      language: Locale,
    }),
    response: Created,
    status: 201,
    handler: async ({ body }, req) => seo.addSite(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'get',
    path: '/seo/overview',
    summary: 'Health score, keywords, tasks and AI visibility at a glance',
    tags: S,
    middleware: ws('seo:view'),
    query: SiteQ,
    response: Any,
    handler: async ({ query }, req) => seo.overview(ctx, actor(req), query.siteId),
  });
  route(r, P, {
    method: 'post',
    path: '/seo/sites/:id/crawl',
    summary: 'Start a site audit',
    tags: S,
    middleware: ws('seo:manage'),
    params: Id,
    response: Any,
    status: 202,
    handler: async ({ params }, req) => seo.startCrawl(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/seo/sites/:id/crawls',
    summary: 'Audit history',
    tags: S,
    middleware: ws('seo:view'),
    params: Id,
    response: List,
    handler: async ({ params }, req) => seo.crawls(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/seo/crawls/:id',
    summary: 'One audit with its issues grouped',
    tags: S,
    middleware: ws('seo:view'),
    params: Id,
    response: Any,
    handler: async ({ params }, req) => seo.crawl(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/seo/keywords/research',
    summary: 'Search volume, competition and trend for keywords',
    tags: S,
    middleware: ws('seo:manage'),
    body: z.object({
      siteId: z.uuid(),
      keywords: z.array(z.string().trim().min(1).max(80)).min(1).max(50),
      language: Locale,
    }),
    response: Any,
    handler: async ({ body }, req) => seo.research(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'get',
    path: '/seo/sites/:id/keywords',
    summary: 'Keywords of a site',
    tags: S,
    middleware: ws('seo:view'),
    params: Id,
    response: List,
    handler: async ({ params }, req) => seo.keywords(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'put',
    path: '/seo/keywords/:id/tracked',
    summary: 'Track or stop tracking a keyword',
    tags: S,
    middleware: ws('seo:manage'),
    params: Id,
    body: z.object({ tracked: z.boolean() }),
    handler: async ({ params, body }, req) => seo.trackKeyword(ctx, actor(req), params.id, body.tracked),
  });
  route(r, P, {
    method: 'get',
    path: '/seo/sites/:id/rankings',
    summary: 'Daily positions of tracked keywords',
    tags: S,
    middleware: ws('seo:view'),
    params: Id,
    query: z.object({ days: z.coerce.number().int().min(7).max(180).default(30) }),
    response: Any,
    handler: async ({ params, query }, req) => seo.rankings(ctx, actor(req), params.id, query.days),
  });
  route(r, P, {
    method: 'post',
    path: '/seo/sites/:id/rank-check',
    summary: 'Check positions now (once a day per site)',
    tags: S,
    middleware: ws('seo:manage'),
    params: Id,
    response: Any,
    status: 202,
    handler: async ({ params }, req) => seo.checkRanksNow(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/seo/social/score',
    summary: 'How findable a social caption is in platform search',
    tags: S,
    middleware: ws('seo:view'),
    body: z.object({
      caption: Text(3000),
      platform: Platform,
      keyword: Text(80),
      altText: z.string().max(300).optional(),
      location: z.string().max(120).optional(),
    }),
    response: Any,
    handler: async ({ body }, req) => seo.socialScore(actor(req), body),
  });
  route(r, P, {
    method: 'post',
    path: '/seo/local',
    summary: 'Local SEO checks per place, compared with how listings read elsewhere',
    tags: S,
    middleware: ws('seo:view'),
    body: z.object({ listings: z.array(Listing).max(10).optional() }),
    response: List,
    handler: async ({ body }, req) => seo.local(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'post',
    path: '/seo/ai-visibility',
    summary: 'Ask an AI assistant a customer question and see whether the brand is named',
    tags: S,
    middleware: ws('ai:use'),
    body: z.object({ siteId: z.uuid(), question: Text(500), language: Lang }),
    response: Any,
    status: 201,
    handler: async ({ body }, req) => seo.aiVisibility(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'get',
    path: '/seo/sites/:id/ai-visibility',
    summary: 'AI visibility checks',
    tags: S,
    middleware: ws('seo:view'),
    params: Id,
    response: List,
    handler: async ({ params }, req) => seo.aiVisibilityChecks(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'get',
    path: '/seo/sites/:id/tasks',
    summary: 'Recommendations and tasks',
    tags: S,
    middleware: ws('seo:view'),
    params: Id,
    response: List,
    handler: async ({ params }, req) => seo.tasks(ctx, actor(req), params.id),
  });
  route(r, P, {
    method: 'post',
    path: '/seo/tasks',
    summary: 'Add a task',
    tags: S,
    middleware: ws('seo:manage'),
    body: z.object({
      siteId: z.uuid(),
      title: Text(160),
      url: z.string().max(300).optional(),
      priority: z.enum(['high', 'medium', 'low']),
      dueDate: Day.optional(),
    }),
    response: Created,
    status: 201,
    handler: async ({ body }, req) => seo.addTask(ctx, actor(req), body),
  });
  route(r, P, {
    method: 'patch',
    path: '/seo/tasks/:id',
    summary: 'Update a task',
    tags: S,
    middleware: ws('seo:manage'),
    params: Id,
    body: z.object({
      status: z.enum(['open', 'in_progress', 'done', 'dismissed']).optional(),
      priority: z.enum(['high', 'medium', 'low']).optional(),
      assigneeId: z.uuid().nullable().optional(),
      dueDate: Day.nullable().optional(),
    }),
    handler: async ({ params, body }, req) => seo.updateTask(ctx, actor(req), params.id, body),
  });
  route(r, P, {
    method: 'get',
    path: '/seo/sites/:id/report',
    summary: 'Monthly SEO summary',
    tags: S,
    middleware: ws('seo:view'),
    params: Id,
    query: z.object({
      month: z
        .string()
        .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
        .optional(),
    }),
    response: Any,
    handler: async ({ params, query }, req) => seo.report(ctx, actor(req), params.id, query.month),
  });

  return r;
}
