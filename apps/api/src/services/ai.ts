/**
 * AI Hub (3.5): Copywriter, Hashtag & Caption Optimizer, Translator (through the AI Gateway: Claude by default,
 * sandbox outside production), Voice-over (self-hosted open voices, a render job), Provider Keys & Usage and the
 * Prompt Library. Image Generator reuses the Creative Studio AI image job.
 *
 * Every request carries the workspace brand voice, passes the input and output safety checks, and is recorded in
 * ai_requests (with the text, so a person can see what was asked and answered). Credits are taken only for an answer
 * that passed the checks, and not at all when the organisation uses its own provider key. Workspace level, ai:use;
 * provider keys need ai:keys_manage and are sealed with the organisation's data key (only the last 4 characters can
 * be read back).
 */
import { AppError } from '@md/core';
import { withTenant } from '@md/db';
import {
  AiError,
  AiGateway,
  ClaudeProvider,
  COPYWRITER,
  HASHTAGS,
  mentionReport,
  TRANSLATE,
  AI_VISIBILITY,
  type BrandVoice,
  type CapabilitySpec,
  type CopywriterInput,
  type HashtagInput,
  type Language,
  type RunResult,
  type TranslateInput,
  type VisibilityInput,
} from '@md/ai-gateway';
import { balances } from '@md/growth';
import { dataKey } from '@md/publishing';
import { openJson, sealJson } from '@md/core/crypto';
import { VoiceOverRequest } from '@md/studio/plan';
import type { AppContext } from '../context.js';
import { audit } from './audit.js';
import { spend } from './billing.js';
import { big, must, type EActor } from './engage-common.js';

const DAY = 86_400_000;

async function brandVoice(ctx: AppContext, a: EActor): Promise<BrandVoice> {
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const ws = await tx.workspace.findUniqueOrThrow({
      where: { id: a.workspaceId },
      select: { name: true, clientName: true },
    });
    const kit = await tx.brandKit.findFirst({
      where: { workspaceId: a.workspaceId, deletedAt: null },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    });
    const v = (kit?.voice ?? {}) as { tone?: string[]; doList?: string[]; dontList?: string[] };
    return {
      brandName: (ws.clientName ?? ws.name).replace(/\s*\(.*\)\s*$/, '').replace(/\s*·.*$/, ''),
      tone: v.tone,
      do: v.doList,
      dont: v.dontList,
      bannedTerms: kit?.bannedWords ?? [],
    };
  });
}

/** The organisation's own Claude key, when one is stored and live AI is on. */
async function ownKey(ctx: AppContext, tenantId: string): Promise<string | null> {
  if (ctx.config.AI_MODE !== 'live') return null;
  return withTenant(ctx.db, tenantId, async (tx) => {
    const row = await tx.aiProviderKey.findFirst({
      where: { tenantId, provider: 'claude', revokedAt: null },
    });
    if (!row) return null;
    const { key } = await dataKey(tx, ctx.keys, tenantId);
    return openJson<{ key: string }>(
      key,
      { ciphertext: Buffer.from(row.ciphertext), iv: Buffer.from(row.iv), authTag: Buffer.from(row.authTag) },
      `ai-key:${row.id}`,
    ).key;
  });
}

function aiError(e: AiError): AppError {
  switch (e.kind) {
    case 'blocked':
    case 'invalid':
      return new AppError('validation_failed', e.code, { input: e.code });
    case 'refused':
      return new AppError('conflict', 'ai_refused', { ai: 'refused' });
    case 'rate_limited':
      return new AppError('rate_limited', 'ai provider busy');
    default:
      return new AppError('provider_unavailable', `ai ${e.kind}`);
  }
}

async function run<I>(
  ctx: AppContext,
  a: EActor,
  spec: CapabilitySpec<I>,
  input: I,
  platform?: string,
): Promise<RunResult & { requestId: string; byoKey: boolean; sandbox: boolean }> {
  must(a, 'ai:use');
  await ctx.limiter.hit('ai:request', a.userId);
  const key = await ownKey(ctx, a.tenantId);
  const gateway = key
    ? new AiGateway(new ClaudeProvider({ apiKey: key, model: ctx.config.AI_MODEL }), ctx.config.AI_MODEL)
    : ctx.growth.ai;
  const quote = gateway.quote(spec, input, !!key);
  if (quote > 0) {
    const bal = await withTenant(ctx.db, a.tenantId, (tx) => balances(tx, a.tenantId));
    if ((bal.ai ?? 0) < quote)
      throw new AppError('conflict', 'insufficient_credits', { credits: 'insufficient' });
  }
  const brand = await brandVoice(ctx, a);
  const record = (data: Record<string, unknown>) =>
    withTenant(ctx.db, a.tenantId, (tx) =>
      tx.aiRequest.create({
        data: {
          tenantId: a.tenantId,
          workspaceId: a.workspaceId,
          userId: a.userId,
          capability: spec.id,
          byoKey: !!key,
          input: input as object,
          ...data,
        } as never,
      }),
    );
  let res: RunResult;
  try {
    res = await gateway.run(spec, input, { brand, byoKey: !!key, platform });
  } catch (e) {
    if (!(e instanceof AiError)) throw e;
    await record({
      provider: gateway.provider.id,
      model: ctx.config.AI_MODEL,
      status: e.kind === 'blocked' ? 'blocked' : 'error',
      error: e.code,
      issues: ((e as AiError & { issues?: unknown[] }).issues ?? []) as object,
    });
    throw aiError(e);
  }
  const issues = [...res.issues, ...res.outputIssues.flat()];
  const row = await record({
    provider: res.provider,
    model: res.model,
    inputTokens: res.usage.inputTokens,
    outputTokens: res.usage.outputTokens,
    costMicros: BigInt(res.costMicros),
    credits: res.credits,
    status: res.status,
    latencyMs: res.latencyMs,
    output: res.output as object,
    issues: issues as object,
  });
  if (res.credits > 0)
    await spend(ctx, a, 'ai', res.credits, `ai_${spec.id}`, { type: 'ai_request', id: row.id });
  return { ...res, requestId: row.id, byoKey: !!key, sandbox: res.provider === 'sandbox' };
}

const view = (r: Awaited<ReturnType<typeof run>>) => ({
  requestId: r.requestId,
  status: r.status,
  output: r.output,
  issues: r.issues,
  outputIssues: r.outputIssues,
  credits: r.credits,
  provider: r.provider,
  model: r.model,
  sandbox: r.sandbox,
  byoKey: r.byoKey,
  fallbackUsed: r.fallbackUsed,
});

export async function copywriter(ctx: AppContext, a: EActor, i: CopywriterInput) {
  return view(await run(ctx, a, COPYWRITER, i, i.platform));
}
export async function hashtags(ctx: AppContext, a: EActor, i: HashtagInput) {
  return view(await run(ctx, a, HASHTAGS, i, i.platform));
}
export async function translate(ctx: AppContext, a: EActor, i: TranslateInput) {
  return view(await run(ctx, a, TRANSLATE, i));
}
/** AI Search Visibility (SEO module) asks the same gateway, then reads where the brand was named. */
export async function visibility(ctx: AppContext, a: EActor, i: VisibilityInput) {
  const r = await run(ctx, a, AI_VISIBILITY, i);
  const out = (r.output ?? { answer: '', mentioned: [] }) as { answer: string; mentioned: string[] };
  return {
    ...view(r),
    answer: out.answer,
    report: mentionReport(out.mentioned ?? [], i.brand, i.competitors),
  };
}

export function quote(
  ctx: AppContext,
  a: EActor,
  capability: 'copywriter' | 'hashtags' | 'translate',
  input: Record<string, unknown>,
) {
  must(a, 'ai:use');
  const spec = { copywriter: COPYWRITER, hashtags: HASHTAGS, translate: TRANSLATE }[
    capability
  ] as CapabilitySpec<unknown>;
  return { credits: spec.credits(input), provider: ctx.growth.aiProvider.id, sandbox: ctx.growth.sandbox.ai };
}

// ───────────── Voice-over ─────────────

export async function voiceOver(ctx: AppContext, a: EActor, body: unknown) {
  must(a, 'ai:use');
  await ctx.limiter.hit('studio:job', a.userId);
  const req = VoiceOverRequest.parse(body);
  if (req.provider === 'sandbox' && ctx.config.NODE_ENV === 'production')
    throw new AppError('validation_failed', 'sandbox voice', { provider: 'unavailable' });
  const job = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.renderJob.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: a.workspaceId,
        kind: 'voice',
        request: req as object,
        createdBy: a.userId,
      },
    }),
  );
  await ctx.queues.render.add('render', { tenantId: a.tenantId, renderJobId: job.id }, { jobId: job.id });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'ai.voice_requested',
    entityType: 'render_job',
    entityId: job.id,
    ...a.meta,
    data: { lang: req.lang, provider: req.provider },
  });
  return { jobId: job.id };
}

export function voices(ctx: AppContext) {
  const sandbox = ctx.config.NODE_ENV !== 'production';
  return [
    {
      provider: 'local',
      label: 'Open voices (self-hosted Piper/Kokoro)',
      languages: ['en', 'fr'],
      available: !!ctx.config.TTS_URL,
      free: true,
    },
    {
      provider: 'sandbox',
      label: 'Development voice (English only)',
      languages: ['en'],
      available: sandbox,
      free: true,
    },
  ];
}

// ───────────── Provider keys and usage ─────────────

export async function usage(ctx: AppContext, a: EActor, days = 30) {
  must(a, 'ai:use');
  const since = new Date(ctx.now().getTime() - days * DAY);
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const rows = await tx.aiRequest.findMany({
      where: { tenantId: a.tenantId, createdAt: { gte: since } },
      select: {
        capability: true,
        status: true,
        credits: true,
        costMicros: true,
        inputTokens: true,
        outputTokens: true,
        createdAt: true,
        workspaceId: true,
        provider: true,
      },
    });
    const byCap: Record<string, { requests: number; credits: number; blocked: number; errors: number }> = {};
    const byDay: Record<string, number> = {};
    let cost = 0;
    for (const r of rows) {
      const c = (byCap[r.capability] ??= { requests: 0, credits: 0, blocked: 0, errors: 0 });
      c.requests += 1;
      c.credits += r.credits;
      if (r.status === 'blocked') c.blocked += 1;
      if (r.status === 'error') c.errors += 1;
      const d = r.createdAt.toISOString().slice(0, 10);
      byDay[d] = (byDay[d] ?? 0) + r.credits;
      cost += big(r.costMicros);
    }
    const keys = await tx.aiProviderKey.findMany({
      where: { tenantId: a.tenantId, revokedAt: null },
      select: { id: true, provider: true, last4: true, createdAt: true },
    });
    const bal = await balances(tx, a.tenantId);
    return {
      days,
      provider: {
        id: ctx.growth.aiProvider.id,
        label: ctx.growth.aiProvider.label,
        model: ctx.config.AI_MODEL,
        sandbox: ctx.growth.sandbox.ai,
        fallbacks: !ctx.growth.sandbox.ai,
      },
      balance: bal.ai ?? 0,
      requests: rows.length,
      thisWorkspace: rows.filter((r) => r.workspaceId === a.workspaceId).length,
      costUsd: Math.round(cost / 10_000) / 100,
      byCapability: byCap,
      byDay: Object.entries(byDay)
        .sort()
        .map(([day, credits]) => ({ day, credits })),
      keys,
      canManageKeys: a.roles.some((r) => ['tenant_owner', 'super_admin'].includes(r)),
    };
  });
}

export async function history(ctx: AppContext, a: EActor) {
  must(a, 'ai:use');
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.aiRequest.findMany({
      where: { workspaceId: a.workspaceId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    }),
  );
  return rows.map((r) => ({
    id: r.id,
    capability: r.capability,
    status: r.status,
    credits: r.credits,
    provider: r.provider,
    model: r.model,
    byoKey: r.byoKey,
    createdAt: r.createdAt,
    input: r.input,
    output: r.output,
    issues: r.issues,
    error: r.error,
  }));
}

export async function saveKey(ctx: AppContext, a: EActor, b: { provider: 'claude'; key: string }) {
  must(a, 'ai:keys_manage');
  if (!/^sk-ant-[A-Za-z0-9_-]{20,}$/.test(b.key))
    throw new AppError('validation_failed', 'key format', { key: 'invalid' });
  const id = await withTenant(ctx.db, a.tenantId, async (tx) => {
    await tx.aiProviderKey.updateMany({
      where: { tenantId: a.tenantId, provider: b.provider, revokedAt: null },
      data: { revokedAt: ctx.now() },
    });
    const { key, version } = await dataKey(tx, ctx.keys, a.tenantId);
    const row = await tx.aiProviderKey.create({
      data: {
        tenantId: a.tenantId,
        provider: b.provider,
        ciphertext: new Uint8Array(0),
        iv: new Uint8Array(0),
        authTag: new Uint8Array(0),
        keyVersion: version,
        last4: b.key.slice(-4),
        createdBy: a.userId,
      },
    });
    const s = sealJson(key, { key: b.key }, `ai-key:${row.id}`);
    await tx.aiProviderKey.update({
      where: { id: row.id },
      data: {
        ciphertext: new Uint8Array(s.ciphertext),
        iv: new Uint8Array(s.iv),
        authTag: new Uint8Array(s.authTag),
      },
    });
    return row.id;
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    actorId: a.userId,
    actorType: 'user',
    action: 'ai.key_saved',
    entityType: 'ai_provider_key',
    entityId: id,
    ...a.meta,
    data: { provider: b.provider },
  });
  return { id, last4: b.key.slice(-4) };
}

export async function revokeKey(ctx: AppContext, a: EActor, id: string) {
  must(a, 'ai:keys_manage');
  const n = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.aiProviderKey.updateMany({
      where: { id, tenantId: a.tenantId, revokedAt: null },
      data: { revokedAt: ctx.now() },
    }),
  );
  if (!n.count) throw new AppError('not_found', 'key not found');
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    actorId: a.userId,
    actorType: 'user',
    action: 'ai.key_revoked',
    entityType: 'ai_provider_key',
    entityId: id,
    ...a.meta,
  });
}

// ───────────── Prompt Library ─────────────

export interface PromptBody {
  title: string;
  capability: 'copywriter' | 'hashtags' | 'translate' | 'image' | 'voice';
  body: string;
  language: Language;
  platform?: string | null | undefined;
  tags: string[];
  shared: boolean;
}

export async function prompts(ctx: AppContext, a: EActor, q: { capability?: string | undefined }) {
  must(a, 'ai:use');
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.prompt.findMany({
      where: {
        deletedAt: null,
        OR: [{ workspaceId: null }, { workspaceId: a.workspaceId }],
        ...(q.capability ? { capability: q.capability } : {}),
      },
      orderBy: [{ uses: 'desc' }, { title: 'asc' }],
      take: 200,
    }),
  );
  return rows.map((p) => ({
    id: p.id,
    title: p.title,
    capability: p.capability,
    body: p.body,
    language: p.language,
    platform: p.platform,
    tags: p.tags,
    uses: p.uses,
    shared: p.workspaceId === null,
    mine: p.createdBy === a.userId,
  }));
}

export async function savePrompt(ctx: AppContext, a: EActor, b: PromptBody, id?: string) {
  must(a, 'ai:use');
  // Sharing with every workspace of the organisation is a manager's call.
  if (b.shared) must(a, 'template:manage');
  const data = {
    title: b.title,
    capability: b.capability,
    body: b.body,
    language: b.language,
    platform: b.platform ?? null,
    tags: b.tags,
    workspaceId: b.shared ? null : a.workspaceId,
  };
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    if (id) {
      const p = await tx.prompt.findFirst({
        where: { id, deletedAt: null, OR: [{ workspaceId: null }, { workspaceId: a.workspaceId }] },
      });
      if (!p) throw new AppError('not_found', 'prompt not found');
      if (p.createdBy !== a.userId) must(a, 'template:manage');
      await tx.prompt.update({ where: { id }, data });
      return { id };
    }
    const p = await tx.prompt.create({ data: { tenantId: a.tenantId, ...data, createdBy: a.userId } });
    return { id: p.id };
  });
}

export async function deletePrompt(ctx: AppContext, a: EActor, id: string) {
  must(a, 'ai:use');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const p = await tx.prompt.findFirst({
      where: { id, deletedAt: null, OR: [{ workspaceId: null }, { workspaceId: a.workspaceId }] },
    });
    if (!p) throw new AppError('not_found', 'prompt not found');
    if (p.createdBy !== a.userId) must(a, 'template:manage');
    await tx.prompt.update({ where: { id }, data: { deletedAt: ctx.now() } });
  });
}

export async function usePrompt(ctx: AppContext, a: EActor, id: string) {
  must(a, 'ai:use');
  const n = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.prompt.updateMany({
      where: { id, deletedAt: null, OR: [{ workspaceId: null }, { workspaceId: a.workspaceId }] },
      data: { uses: { increment: 1 } },
    }),
  );
  if (!n.count) throw new AppError('not_found', 'prompt not found');
}
