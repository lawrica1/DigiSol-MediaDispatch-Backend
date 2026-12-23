import { z } from 'zod';
import {
  applyDocument,
  cueTexts,
  dataFields,
  lexiconHits,
  library,
  newDocument,
  type Check,
  type Content,
  type Master,
  type PhotoFacts,
} from '@md/creative-library';
import {
  cost,
  IMAGE_PROVIDERS,
  SCENE_PROVIDERS,
  VOICE_PROVIDERS,
  addCost,
  type Cost,
  type SceneProvider,
} from './pricing.js';

export const Aspect = z.enum(['9:16', '16:9', '1:1']);
export type Aspect = z.infer<typeof Aspect>;

export const Brief = z.object({
  templateCode: z.string().regex(/^TPL-[A-Z]{3}-A\d{1,2}-\d{3}$/),
  lang: z.enum(['en', 'fr', 'pcm']),
  aspect: Aspect,
  seconds: z.number().int().min(6).max(60),
  goal: z.string().max(300).default(''),
});
export type Brief = z.infer<typeof Brief>;

export const Scene = z.object({
  id: z.string().min(1).max(40),
  role: z.enum(['hook', 'problem', 'guide', 'plan', 'success', 'cta']),
  line: z.string().max(300),
  caption: z.string().max(300),
  visual: z.string().max(600),
  provider: z.enum(['template', 'ltx', 'wan', 'seedance', 'sandbox']),
  seconds: z.number().min(2).max(15),
  /** generated preview clip (storage key) and whether it was AI */
  clipKey: z.string().max(300).nullable().default(null),
  clipFor: z.string().max(80).nullable().default(null),
});
export type Scene = z.infer<typeof Scene>;

export const Script = z.object({ scenes: z.array(Scene).min(1).max(12) });
export type Script = z.infer<typeof Script>;

export const VideoSettings = z.object({
  voice: z.enum(['none', 'local', 'elevenlabs', 'sandbox']).default('none'),
  voiceName: z.string().max(60).default('default'),
  music: z.enum(['none', 'calm', 'upbeat']).default('calm'),
  burnCaptions: z.boolean().default(true),
  transition: z.enum(['fade', 'cut']).default('fade'),
  variant: z.enum(['light', 'navy', 'kit-light', 'kit-dark']).default('light'),
  photos: z.record(z.string(), z.uuid()).default({}),
});
export type VideoSettings = z.infer<typeof VideoSettings>;

/** Library format that carries the scene cards for an aspect: a video format of the master, else a still format. */
export function sceneFormat(m: Master, aspect: Aspect): string {
  const prefs: Record<Aspect, string[]> = {
    '9:16': ['video-9x16-30', 'video-9x16-15', 'story-9x16', 'wa-status'],
    '16:9': ['video-16x9-30', 'video-16x9-15', 'web-hero', 'yt-thumb'],
    '1:1': ['feed-1x1', 'feed-4x5'],
  };
  const fm = library().meta.fm;
  return (
    prefs[aspect].find((f) => m.formats.includes(f)) ?? prefs[aspect].find((f) => fm[f]) ?? m.formats[0]!
  );
}

/**
 * Storyboard from the template's approved copy (StoryBrand order): hook, problem, guide, up to three plan steps,
 * success, call to action on the end card. No AI is needed to start: every line comes from the approved copy bank;
 * the person edits lines and swaps template scenes for AI scenes where footage helps.
 */
export function storyboard(m: Master, b: Brief): Script {
  const c: Content = m.content[b.lang] ?? m.content.en;
  const s = (k: string) => (typeof c[k] === 'string' ? (c[k] as string) : '');
  type Beat = { role: Scene['role']; line: string; visual: string };
  const all: Beat[] = [
    {
      role: 'hook',
      line: s('pq_line') || c.headline,
      visual: `Opening shot that shows the problem: ${s('pain_line') || c.headline}`,
    },
    {
      role: 'problem',
      line: s('pain_line'),
      visual: `The pain in daily life for ${String(m.storybrand.character ?? 'the customer')}`,
    },
    {
      role: 'guide',
      line: c.headline,
      visual: `${m.unit_name} team at work, real setting in Cameroon (real people only with consent)`,
    },
    ...(c.steps ?? []).slice(0, 3).map((st) => ({ role: 'plan' as const, line: st, visual: `Step: ${st}` })),
    { role: 'success', line: s('win_line'), visual: `Result: ${s('win_line')}` },
    { role: 'cta', line: c.cta ?? '', visual: 'End card with logo and call to action' },
  ];
  const beats = all.filter((x) => x.line.trim());
  const per = Math.max(2, Math.min(15, Math.round((b.seconds / beats.length) * 10) / 10));
  return {
    scenes: beats.map((x, i) => ({
      id: `s${i + 1}`,
      role: x.role,
      line: x.line,
      caption: x.line,
      visual: x.visual,
      provider: 'template' as SceneProvider,
      seconds: per,
      clipKey: null,
      clipFor: null,
    })),
  };
}

export const sceneHash = (
  s: Scene,
  settings: Pick<VideoSettings, 'variant' | 'photos'>,
  b: Pick<Brief, 'aspect' | 'lang'>,
) =>
  JSON.stringify([
    s.provider,
    s.line,
    s.role,
    s.visual,
    s.seconds,
    settings.variant,
    settings.photos,
    b.aspect,
    b.lang,
  ]).slice(0, 2000);

/** Frame of the scene format a template scene uses: first frame for openings, the last (end card) for the CTA. */
export function sceneFrame(format: string, role: Scene['role']): number {
  const n = library().meta.fm[format]?.frames.length ?? 1;
  if (role === 'cta') return n - 1;
  if (role === 'hook' || role === 'problem') return 0;
  return Math.min(1, n - 1);
}

export function estimate(
  script: Script,
  settings: VideoSettings,
  usdToXaf: number,
  regenerateAll = false,
): { total: Cost; scenes: (Cost & { id: string })[]; voice: Cost } {
  const scenes = script.scenes.map((s) => ({
    id: s.id,
    ...(regenerateAll || !s.clipKey
      ? cost(SCENE_PROVIDERS[s.provider], s.seconds, usdToXaf)
      : { xaf: 0, credits: 0 }),
  }));
  const chars = script.scenes.reduce((n, s) => n + s.line.length, 0);
  const voice = cost(VOICE_PROVIDERS[settings.voice], chars / 1000, usdToXaf);
  const total = scenes.reduce<Cost>((a, b) => addCost(a, b), voice);
  return { total, scenes, voice };
}

export { IMAGE_PROVIDERS };

function item(rule: string, status: Check['status'], en: string, fr: string): Check {
  return { rule, status, detail: { en, fr }, blocks: status === 'blocking' || status === 'fail' };
}

/** Video Brand & Compliance Check (module rules: logo, captions, safe zones via the template, voice and lexicon, AI label). */
export function videoChecks(p: {
  master: Master;
  brief: Brief;
  script: Script;
  settings: VideoSettings;
  photos: Map<string, PhotoFacts>;
  bannedWords: string[];
  now: Date;
  credentials: boolean;
  budget: { ok: boolean; leftXaf: number; needXaf: number };
}): Check[] {
  const out: Check[] = [];
  const lines = p.script.scenes.flatMap((s) => [s.line, s.caption]);
  const lx = lexiconHits(lines, p.bannedWords);
  out.push(
    lx.length
      ? item('lexicon', 'fail', `Words to avoid: ${lx.join(', ')}`, `Mots à éviter : ${lx.join(', ')}`)
      : item(
          'lexicon',
          'pass',
          'Script and captions use approved wording',
          'Script et sous-titres conformes',
        ),
  );
  const df = dataFields(lines);
  out.push(
    df.length
      ? item(
          'verify_block',
          'blocking',
          `Fill these fields in the script: ${df.join(', ')}`,
          `Remplissez ces champs dans le script : ${df.join(', ')}`,
        )
      : item('verify_block', 'pass', 'Every data field is filled', 'Tous les champs sont remplis'),
  );
  const total = p.script.scenes.reduce((n, s) => n + s.seconds, 0);
  out.push(
    total < 6 || total > 60
      ? item(
          'duration',
          'fail',
          `Video is ${total.toFixed(1)} s; it must be 6 to 60 s`,
          `La vidéo dure ${total.toFixed(1)} s ; elle doit durer de 6 à 60 s`,
        )
      : item('duration', 'pass', `${total.toFixed(1)} s`, `${total.toFixed(1)} s`),
  );
  out.push(
    p.script.scenes.at(-1)?.role === 'cta' && p.script.scenes.at(-1)?.provider === 'template'
      ? item(
          'logo',
          'pass',
          'Ends on the branded end card with logo and call to action',
          'Se termine sur la carte de fin avec logo et appel à l’action',
        )
      : item(
          'logo',
          'blocking',
          'The last scene must be the template end card (logo and call to action)',
          'La dernière scène doit être la carte de fin du modèle',
        ),
  );
  out.push(
    item(
      'captions',
      'pass',
      p.settings.burnCaptions
        ? 'Captions burned in and delivered as SRT'
        : 'Captions delivered as SRT (not burned in)',
      p.settings.burnCaptions ? 'Sous-titres incrustés et fournis en SRT' : 'Sous-titres fournis en SRT',
    ),
  );
  const templateScenes = p.script.scenes.filter((s) => s.provider === 'template');
  const photoSlot = p.master.slots.some((s) => s.type === 'photo');
  if (templateScenes.length && photoSlot) {
    const id = p.settings.photos.photo_main;
    const f = id ? p.photos.get(id) : undefined;
    out.push(
      !f || f.isPlaceholder || f.deleted
        ? item(
            'placeholder_block',
            'blocking',
            'Template scenes still show the placeholder photo: choose a real photo',
            'Les scènes du modèle montrent encore la photo provisoire',
          )
        : item('placeholder_block', 'pass', 'Real photo placed', 'Vraie photo en place'),
    );
    if (f && !f.isPlaceholder) {
      out.push(
        f.consent === true
          ? item('consent', 'pass', 'Consent on file', 'Consentement enregistré')
          : item(
              'consent',
              'blocking',
              'Record consent for the people in the photo',
              'Enregistrez le consentement des personnes sur la photo',
            ),
      );
      if (f.rightsExpireAt && f.rightsExpireAt <= p.now)
        out.push(
          item(
            'rights',
            'blocking',
            'Usage rights for the photo have expired',
            'Les droits d’usage de la photo ont expiré',
          ),
        );
      if (f.scanStatus !== 'clean')
        out.push(
          item(
            'virus_scan',
            'blocking',
            'The photo has not passed the virus scan',
            'La photo n’a pas passé l’analyse antivirus',
          ),
        );
    }
  }
  const aiScenes = p.script.scenes.filter((s) => s.provider !== 'template');
  if (aiScenes.length) {
    const notLive = aiScenes.filter((s) => !SCENE_PROVIDERS[s.provider].live);
    out.push(
      notLive.length
        ? item(
            'provider',
            'blocking',
            `${notLive.map((s) => SCENE_PROVIDERS[s.provider].name).join(', ')} connect with the AI Gateway (sub-phase 3.5); use template or sandbox scenes for now`,
            'Ces fournisseurs IA arrivent avec la passerelle IA (3.5)',
          )
        : item('provider', 'pass', 'Scene providers available', 'Fournisseurs disponibles'),
    );
    out.push(
      p.credentials
        ? item(
            'ai_label',
            'pass',
            'AI scenes: the AI label and content credentials (C2PA) are added; never shown as real footage',
            'Scènes IA : mention IA et identifiants de contenu (C2PA) ajoutés',
          )
        : item(
            'ai_label',
            'blocking',
            'Content credentials are not configured, so AI video cannot be exported',
            'Identifiants de contenu non configurés : export IA impossible',
          ),
    );
  } else out.push(item('ai_label', 'not applicable', 'No AI scenes', 'Aucune scène IA'));
  out.push(
    p.budget.ok
      ? item(
          'budget',
          'pass',
          `Within budget (${p.budget.leftXaf} XAF left this month)`,
          `Dans le budget (${p.budget.leftXaf} XAF restants ce mois-ci)`,
        )
      : item(
          'budget',
          'blocking',
          `Needs ${p.budget.needXaf} XAF; only ${p.budget.leftXaf} XAF left in this month's video budget`,
          `Il faut ${p.budget.needXaf} XAF ; il reste ${p.budget.leftXaf} XAF ce mois-ci`,
        ),
  );
  return out;
}

export function captionCues(script: Script, fade: number) {
  const cues: { start: number; end: number; text: string }[] = [];
  let t = 0;
  script.scenes.forEach((s, k) => {
    const last = k === script.scenes.length - 1;
    // A scene's captions end before the crossfade into the next scene, so two cues never show at once.
    const span = Math.max(0.5, s.seconds - (last ? 0 : fade) - 0.2);
    const texts = cueTexts([s.caption]);
    const d = span / Math.max(1, texts.length);
    texts.forEach((text, i) =>
      cues.push({ start: t + 0.1 + i * d, end: t + 0.1 + (i + 1) * d - 0.05, text }),
    );
    t += s.seconds - fade;
  });
  return cues;
}

/** The template document a scene card renders: the master with the scene line as the headline. */
export function sceneDocument(m: Master, b: Brief, settings: VideoSettings, s: Scene) {
  const format = sceneFormat(m, b.aspect);
  const doc = {
    ...newDocument(m, library().meta, { format, lang: b.lang, variant: settings.variant }),
    format,
    fields: (s.role === 'cta' ? {} : { headline: s.line }) as Record<string, string>,
    photos: settings.photos,
  };
  return { doc, rendered: applyDocument(m, doc), format, frame: sceneFrame(format, s.role) };
}
