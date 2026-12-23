import { z } from 'zod';
import { cost, IMAGE_PROVIDERS, type ImageProvider } from './pricing.js';

/** Requests stored on render_jobs.request, validated by the API on the way in and by the worker on the way out. */

export const ExportRequest = z.object({
  formats: z.array(z.string().min(1).max(40)).min(1).max(40),
  langs: z
    .array(z.enum(['en', 'fr', 'pcm']))
    .min(1)
    .max(3),
  presets: z
    .array(z.enum(['standard', 'lite', 'ultra']))
    .min(1)
    .max(3),
  targetMb: z.number().min(0.5).max(500).nullable(),
  campaign: z.string().trim().min(1).max(80),
  pack: z.boolean(),
  burnCaptions: z.boolean().default(true),
  music: z.enum(['none', 'calm', 'upbeat']).default('none'),
});
export type ExportRequest = z.infer<typeof ExportRequest>;

export const VideoRequest = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('scenes'), sceneIds: z.array(z.string().max(40)).max(12).optional() }),
  z.object({
    mode: z.literal('render'),
    presets: z
      .array(z.enum(['standard', 'lite', 'ultra']))
      .min(1)
      .max(3),
    targetMb: z.number().min(0.5).max(500).nullable(),
    campaign: z.string().trim().min(1).max(80),
  }),
]);
export type VideoRequest = z.infer<typeof VideoRequest>;

/** AI Generate (Creative Studio): request stored on render_jobs.request for kind "ai_image". */
export const AiImageRequest = z.object({
  prompt: z.string().trim().min(3).max(600),
  provider: z.enum(['flux', 'sandbox']),
  aspect: z.enum(['1:1', '4:5', '9:16', '16:9']),
  count: z.number().int().min(1).max(4),
  campaign: z.string().trim().min(1).max(80).default('AI images'),
});
export type AiImageRequest = z.infer<typeof AiImageRequest>;

export function estimateAiImage(req: Pick<AiImageRequest, 'provider' | 'count'>, usdToXaf: number) {
  const p = IMAGE_PROVIDERS[req.provider as ImageProvider];
  return { provider: p, ...cost(p, req.count, usdToXaf) };
}

/** Plain checks before anything is generated or charged. */
export function aiImageChecks(
  req: AiImageRequest,
  o: { credentials: boolean; budget: { ok: boolean; leftXaf: number; needXaf: number } },
) {
  const p = IMAGE_PROVIDERS[req.provider];
  return [
    {
      rule: 'provider',
      status: p.live ? 'pass' : 'fail',
      message: p.live ? `${p.name} is available` : `${p.name} is switched on with the AI Gateway (Phase 3.5)`,
    },
    {
      rule: 'ai_label',
      status: o.credentials ? 'pass' : 'fail',
      message: o.credentials
        ? 'Images will carry Content Credentials and an AI label'
        : 'Content Credentials are not configured, so AI images cannot be made',
    },
    {
      rule: 'budget',
      status: o.budget.ok ? 'pass' : 'fail',
      message: o.budget.ok
        ? `Within this month's budget (${o.budget.leftXaf} XAF left)`
        : `Needs ${o.budget.needXaf} XAF, only ${o.budget.leftXaf} XAF left this month`,
    },
  ] as const;
}

/**
 * AI Hub voice-over (3.5): one narration file in the Media Library. "local" = DigiSol's self-hosted open voices
 * (Piper/Kokoro, TTS_URL); "sandbox" = the development voice (English only). Free in both cases.
 */
export const VoiceOverRequest = z.object({
  text: z.string().trim().min(2).max(1200),
  lang: z.enum(['en', 'fr', 'pcm']),
  provider: z.enum(['local', 'sandbox']),
  voice: z.string().trim().max(60).default('default'),
  title: z.string().trim().min(1).max(80).default('Voice-over'),
  campaign: z.string().trim().min(1).max(80).default('Voice-overs'),
});
export type VoiceOverRequest = z.infer<typeof VoiceOverRequest>;
