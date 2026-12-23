import { describe, expect, it } from 'vitest';
import { library, type PhotoFacts } from '@md/creative-library';
import {
  Brief,
  captionCues,
  estimate,
  sceneDocument,
  sceneFormat,
  sceneFrame,
  sceneHash,
  storyboard,
  VideoSettings,
  videoChecks,
  type Script,
} from './storyboard.js';

const m = library().byId.get('TPL-GRP-A1-001')!;
const brief = Brief.parse({ templateCode: m.id, lang: 'en', aspect: '9:16', seconds: 30 });
const settings = VideoSettings.parse({});
const PHOTO = '0193a5c2-0000-7000-8000-000000000001';
const now = new Date('2026-12-09T10:00:00Z');
const okBudget = { ok: true, leftXaf: 50_000, needXaf: 0 };
const facts = (f: Partial<PhotoFacts> = {}): Map<string, PhotoFacts> =>
  new Map([
    [
      PHOTO,
      {
        id: PHOTO,
        isPlaceholder: false,
        aiGenerated: false,
        scanStatus: 'clean',
        consent: true,
        rightsExpireAt: null,
        deleted: false,
        ...f,
      },
    ],
  ]);
const status = (c: { rule: string; status: string }[], rule: string) =>
  c.find((x) => x.rule === rule)?.status;

describe('storyboard', () => {
  it('builds StoryBrand beats from approved copy, ending on the template end card', () => {
    const s = storyboard(m, brief);
    expect(s.scenes.map((x) => x.role)).toEqual([
      'hook',
      'problem',
      'guide',
      'plan',
      'plan',
      'plan',
      'success',
      'cta',
    ]);
    expect(s.scenes[0]!.line).toBe(m.content.en.pq_line);
    expect(s.scenes.every((x) => x.provider === 'template')).toBe(true);
    const total = s.scenes.reduce((n, x) => n + x.seconds, 0);
    expect(total).toBeGreaterThanOrEqual(28);
    expect(total).toBeLessThanOrEqual(32);
  });
  it('uses the language the person chose', () => {
    const fr = storyboard(m, { ...brief, lang: 'fr' });
    expect(fr.scenes[2]!.line).toBe(m.content.fr!.headline);
  });
  it('picks the video format for the aspect and the right frame per role', () => {
    expect(sceneFormat(m, '9:16')).toBe('video-9x16-30');
    expect(sceneFormat(m, '16:9')).toBe('video-16x9-30');
    expect(sceneFormat(m, '1:1')).toBe('feed-4x5');
    const n = library().meta.fm['video-9x16-30']!.frames.length;
    expect(sceneFrame('video-9x16-30', 'hook')).toBe(0);
    expect(sceneFrame('video-9x16-30', 'cta')).toBe(n - 1);
  });
  it('changes the scene hash only when something that affects the clip changes', () => {
    const s = storyboard(m, brief).scenes[0]!;
    const h = sceneHash(s, settings, brief);
    expect(sceneHash({ ...s, caption: 'other caption' }, settings, brief)).toBe(h);
    expect(sceneHash({ ...s, line: 'New line' }, settings, brief)).not.toBe(h);
    expect(sceneHash(s, { ...settings, variant: 'navy' }, brief)).not.toBe(h);
  });
  it('estimates only scenes that need generating, plus voice', () => {
    const s = storyboard(m, brief);
    const script: Script = {
      scenes: s.scenes.map((x, i) => (i === 1 ? { ...x, provider: 'seedance', seconds: 4 } : x)),
    };
    const e = estimate(script, { ...settings, voice: 'elevenlabs' }, 600);
    expect(e.scenes[1]!.xaf).toBe(360);
    expect(e.voice.xaf).toBeGreaterThan(0);
    expect(e.total.xaf).toBe(360 + e.voice.xaf);
    const done: Script = { scenes: script.scenes.map((x) => ({ ...x, clipKey: 'k' })) };
    expect(estimate(done, settings, 600).total.xaf).toBe(0);
    expect(estimate(done, settings, 600, true).total.xaf).toBe(360);
  });
  it('spreads caption cues across each scene with the crossfade overlap', () => {
    const s = storyboard(m, brief);
    const cues = captionCues(s, 0.4);
    expect(cues.length).toBeGreaterThanOrEqual(s.scenes.length);
    for (let i = 1; i < cues.length; i++) expect(cues[i]!.start).toBeGreaterThanOrEqual(cues[i - 1]!.end);
    expect(cues.every((c) => c.text.split('\n').every((l) => l.length <= 32))).toBe(true);
  });
  it('renders a scene card with the line as headline; the end card keeps the template copy', () => {
    const s = storyboard(m, brief).scenes;
    const d = sceneDocument(m, brief, settings, s[0]!);
    expect(d.doc.fields).toEqual({ headline: s[0]!.line });
    expect(d.format).toBe('video-9x16-30');
    expect(sceneDocument(m, brief, settings, s.at(-1)!).doc.fields).toEqual({});
  });
});

describe('video Brand & Compliance Check', () => {
  const script = storyboard(m, brief);
  const base = {
    master: m,
    brief,
    script,
    settings: { ...settings, photos: { photo_main: PHOTO } },
    photos: facts(),
    bannedWords: [],
    now,
    credentials: true,
    budget: okBudget,
  };
  it('passes a template video with a real, consented photo', () => {
    const c = videoChecks(base);
    expect(c.filter((x) => x.blocks)).toEqual([]);
    expect(status(c, 'ai_label')).toBe('not applicable');
  });
  it('blocks placeholder photos, missing consent, expired rights and unscanned files', () => {
    expect(
      status(videoChecks({ ...base, photos: facts({ isPlaceholder: true }) }), 'placeholder_block'),
    ).toBe('blocking');
    expect(status(videoChecks({ ...base, settings }), 'placeholder_block')).toBe('blocking');
    expect(status(videoChecks({ ...base, photos: facts({ consent: null }) }), 'consent')).toBe('blocking');
    expect(
      status(videoChecks({ ...base, photos: facts({ rightsExpireAt: new Date('2026-01-01') }) }), 'rights'),
    ).toBe('blocking');
    expect(status(videoChecks({ ...base, photos: facts({ scanStatus: 'pending' }) }), 'virus_scan')).toBe(
      'blocking',
    );
  });
  it('blocks banned words, unfilled fields, bad length and a missing end card', () => {
    const edit = (f: (s: Script['scenes']) => Script['scenes']) => ({
      ...base,
      script: { scenes: f(script.scenes.map((x) => ({ ...x }))) },
    });
    expect(status(videoChecks({ ...base, bannedWords: ['survey'] }), 'lexicon')).toBe('fail');
    expect(
      status(
        videoChecks(
          edit((s) => {
            s[0]!.line = 'Save [PRICE] today';
            return s;
          }),
        ),
        'verify_block',
      ),
    ).toBe('blocking');
    expect(status(videoChecks(edit((s) => s.map((x) => ({ ...x, seconds: 15 })))), 'duration')).toBe('fail');
    expect(status(videoChecks(edit((s) => s.slice(0, -1))), 'logo')).toBe('blocking');
  });
  it('blocks AI scenes from providers that are not live, and AI without content credentials', () => {
    const ai = (p: 'seedance' | 'sandbox') => ({
      ...base,
      script: { scenes: script.scenes.map((x, i) => (i === 1 ? { ...x, provider: p } : x)) },
    });
    expect(status(videoChecks(ai('seedance')), 'provider')).toBe('blocking');
    expect(status(videoChecks(ai('sandbox')), 'provider')).toBe('pass');
    expect(status(videoChecks({ ...ai('sandbox'), credentials: false }), 'ai_label')).toBe('blocking');
    expect(status(videoChecks({ ...base, budget: { ok: false, leftXaf: 10, needXaf: 900 } }), 'budget')).toBe(
      'blocking',
    );
  });
});
