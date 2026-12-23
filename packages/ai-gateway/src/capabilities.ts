/**
 * What the gateway can do. Each capability fixes its prompt, its output schema, its effort and its credit price,
 * so the AI Hub screens, the SEO module and the API all ask for the same thing the same way.
 */
import type { Effort } from './types.js';

export const LANGUAGES = ['en', 'fr', 'pcm'] as const;
export type Language = (typeof LANGUAGES)[number];
const LANG_NAME: Record<Language, string> = {
  en: 'English',
  fr: 'French',
  pcm: 'Cameroonian Pidgin English',
};

/** Character limits used for warnings (platform caption limits). */
export const PLATFORM_LIMITS: Record<string, number> = {
  x: 280,
  threads: 500,
  instagram: 2200,
  tiktok: 2200,
  facebook: 5000,
  linkedin: 3000,
  youtube: 5000,
  whatsapp: 1024,
  telegram: 4096,
  google_business: 1500,
  pinterest: 500,
};

export interface CopywriterInput {
  brief: string;
  platform: string;
  language: Language;
  count: number;
  goal?: string | undefined;
}
export interface HashtagInput {
  caption: string;
  platform: string;
  language: Language;
}
export interface TranslateInput {
  text: string;
  to: Language;
  from?: Language | undefined;
}
export interface VisibilityInput {
  question: string;
  brand: string;
  competitors: string[];
  language: Language;
}

export type CapabilityId = 'copywriter' | 'hashtags' | 'translate' | 'ai_visibility';

export interface CapabilitySpec<I> {
  id: CapabilityId;
  effort: Effort;
  maxTokens: number;
  maxInputChars: number;
  credits: (i: I) => number;
  /** text the safety input check reads */
  inputText: (i: I) => string;
  user: (i: I) => string;
  schema: Record<string, unknown>;
  /** the strings in the answer that the output check reads */
  outputs: (json: unknown) => string[];
}

const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
});
const str = { type: 'string' };
const strs = { type: 'array', items: str };
const wrap = (tag: string, s: string) => {
  // nosemgrep -- reviewed: tag is a fixed internal name, never user input
  const re = new RegExp(`</?${tag}>`, 'gi');
  return `<${tag}>\n${s.replace(re, '')}\n</${tag}>`;
};

export const COPYWRITER: CapabilitySpec<CopywriterInput> = {
  id: 'copywriter',
  effort: 'medium',
  maxTokens: 4000,
  maxInputChars: 4000,
  credits: (i) => Math.max(1, Math.min(5, i.count)),
  inputText: (i) => i.brief,
  user: (i) =>
    [
      `Write ${Math.max(1, Math.min(5, i.count))} different post variants in ${LANG_NAME[i.language]} for ${i.platform}${PLATFORM_LIMITS[i.platform] ? ` (at most ${PLATFORM_LIMITS[i.platform]} characters each)` : ''}.`,
      i.goal ? `Goal: ${i.goal.slice(0, 200)}.` : '',
      'Each variant needs a short hook (first line) and the full text. Vary the angle between variants.',
      wrap('brief', i.brief),
    ]
      .filter(Boolean)
      .join('\n'),
  schema: obj({ variants: { type: 'array', items: obj({ hook: str, text: str }) } }),
  outputs: (j) => ((j as { variants?: { text: string }[] }).variants ?? []).map((v) => v.text),
};

export const HASHTAGS: CapabilitySpec<HashtagInput> = {
  id: 'hashtags',
  effort: 'low',
  maxTokens: 2000,
  maxInputChars: 3000,
  credits: () => 1,
  inputText: (i) => i.caption,
  user: (i) =>
    [
      `Improve this ${i.platform} caption for discovery in ${LANG_NAME[i.language]}: keep its meaning and facts, put the key words early, and suggest 3 to 8 relevant hashtags (local Cameroon tags where they fit, no banned or misleading tags).`,
      'Also list short notes on what you changed.',
      wrap('text', i.caption),
    ].join('\n'),
  schema: obj({ caption: str, hashtags: strs, notes: strs }),
  outputs: (j) => [(j as { caption?: string }).caption ?? ''],
};

export const TRANSLATE: CapabilitySpec<TranslateInput> = {
  id: 'translate',
  effort: 'low',
  maxTokens: 6000,
  maxInputChars: 5000,
  credits: (i) => Math.max(1, Math.ceil(i.text.length / 1000)),
  inputText: (i) => i.text,
  user: (i) =>
    [
      `Translate into ${LANG_NAME[i.to]}${i.from ? ` from ${LANG_NAME[i.from]}` : ''}. Keep names, prices, numbers, hashtags and links exactly. Adapt idioms naturally for Cameroon; do not add claims.`,
      'List any phrase you were unsure of in notes.',
      wrap('text', i.text),
    ].join('\n'),
  schema: obj({ text: str, notes: strs }),
  outputs: (j) => [(j as { text?: string }).text ?? ''],
};

export const AI_VISIBILITY: CapabilitySpec<VisibilityInput> = {
  id: 'ai_visibility',
  effort: 'low',
  maxTokens: 3000,
  maxInputChars: 500,
  credits: () => 2,
  inputText: (i) => i.question,
  user: (i) =>
    [
      `Answer this question the way a helpful assistant would for someone in Cameroon, in ${LANG_NAME[i.language]}, naming the businesses or products you would recommend if you know any.`,
      'Then list every business or brand name you mentioned, in order.',
      wrap('question', i.question),
    ].join('\n'),
  schema: obj({ answer: str, mentioned: strs }),
  outputs: () => [],
};

export const CAPABILITIES = {
  copywriter: COPYWRITER,
  hashtags: HASHTAGS,
  translate: TRANSLATE,
  ai_visibility: AI_VISIBILITY,
} as const;

/** Where the brand and its competitors appear in an answer (for AI Search Visibility). */
export function mentionReport(mentioned: string[], brand: string, competitors: string[]) {
  const norm = (s: string) =>
    s
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  const pos = (name: string) => {
    const n = norm(name);
    const i = mentioned.findIndex((m) => norm(m).includes(n) || (norm(m).length > 2 && n.includes(norm(m))));
    return i < 0 ? null : i + 1;
  };
  return {
    brand: { name: brand, position: pos(brand) },
    competitors: competitors.map((c) => ({ name: c, position: pos(c) })),
    total: mentioned.length,
  };
}
