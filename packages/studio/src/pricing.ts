/**
 * Generation prices (indicative until Billing, 3.5, confirms the credit price). Sources in the 3.3 research dossier
 * (R13): LTX-2 Fast $0.04/s at 1080p (fal), Seedance 2.0 about $0.15/s at 720p, Seedance 2.0 Fast about $0.09/s.
 * Template scenes and self-hosted voices (Piper/Kokoro) cost nothing beyond the server.
 */
export const XAF_PER_CREDIT = 10;

export type SceneProvider = 'template' | 'ltx' | 'wan' | 'seedance' | 'sandbox';
export type VoiceProvider = 'none' | 'local' | 'elevenlabs' | 'sandbox';
export type ImageProvider = 'flux' | 'sandbox';

export interface ProviderInfo {
  id: string;
  name: string;
  /** USD per output second (scenes), per 1,000 characters (voice) or per image */
  usd: number;
  unit: 'second' | 'kchar' | 'image';
  paid: boolean;
  /** open model on DigiSol's own on-demand GPU (default) or a paid service (opt-in) */
  kind: 'none' | 'open' | 'paid' | 'sandbox';
  /** live adapters arrive with the AI Gateway in 3.5; until then only template and sandbox run */
  live: boolean;
}

export const SCENE_PROVIDERS: Record<SceneProvider, ProviderInfo> = {
  template: {
    id: 'template',
    name: 'Template scene (no AI)',
    usd: 0,
    unit: 'second',
    paid: false,
    kind: 'none',
    live: true,
  },
  ltx: {
    id: 'ltx',
    name: 'LTX-2.3 (open model, on-demand GPU)',
    usd: 0.04,
    unit: 'second',
    paid: false,
    kind: 'open',
    live: false,
  },
  wan: {
    id: 'wan',
    name: 'Wan 2.2 (open model, on-demand GPU)',
    usd: 0.05,
    unit: 'second',
    paid: false,
    kind: 'open',
    live: false,
  },
  seedance: {
    id: 'seedance',
    name: 'Seedance 2.0 (paid option)',
    usd: 0.15,
    unit: 'second',
    paid: true,
    kind: 'paid',
    live: false,
  },
  sandbox: {
    id: 'sandbox',
    name: 'Sandbox AI scene (test only)',
    usd: 0.04,
    unit: 'second',
    paid: false,
    kind: 'sandbox',
    live: true,
  },
};

export const VOICE_PROVIDERS: Record<VoiceProvider, ProviderInfo> = {
  none: { id: 'none', name: 'No voice-over', usd: 0, unit: 'kchar', paid: false, kind: 'none', live: true },
  local: {
    id: 'local',
    name: 'Piper / Kokoro (open voices, self-hosted)',
    usd: 0,
    unit: 'kchar',
    paid: false,
    kind: 'open',
    live: true,
  },
  elevenlabs: {
    id: 'elevenlabs',
    name: 'ElevenLabs (paid option)',
    usd: 0.18,
    unit: 'kchar',
    paid: true,
    kind: 'paid',
    live: false,
  },
  sandbox: {
    id: 'sandbox',
    name: 'Sandbox voice (English test voice)',
    usd: 0,
    unit: 'kchar',
    paid: false,
    kind: 'sandbox',
    live: true,
  },
};

export const IMAGE_PROVIDERS: Record<ImageProvider, ProviderInfo> = {
  flux: {
    id: 'flux',
    name: 'FLUX (open model, on-demand GPU)',
    usd: 0.025,
    unit: 'image',
    paid: false,
    kind: 'open',
    live: false,
  },
  sandbox: {
    id: 'sandbox',
    name: 'Sandbox AI image (test only)',
    usd: 0.025,
    unit: 'image',
    paid: false,
    kind: 'sandbox',
    live: true,
  },
};

export interface Cost {
  xaf: number;
  credits: number;
}

export function cost(p: ProviderInfo, units: number, usdToXaf: number): Cost {
  const xaf = Math.ceil(p.usd * units * usdToXaf);
  return { xaf, credits: Math.ceil(xaf / XAF_PER_CREDIT) };
}

export function addCost(a: Cost, b: Cost): Cost {
  return { xaf: a.xaf + b.xaf, credits: a.credits + b.credits };
}

/** Budget rule: nothing renders above the workspace's monthly video budget. */
export function withinBudget(spentThisMonthXaf: number, estimateXaf: number, budgetXaf: number) {
  const left = Math.max(0, budgetXaf - spentThisMonthXaf);
  return { ok: estimateXaf <= left, leftXaf: left, needXaf: estimateXaf };
}
