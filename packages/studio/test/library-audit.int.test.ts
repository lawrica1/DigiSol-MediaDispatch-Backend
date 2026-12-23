/**
 * Re-runs the Phase 4 library audit inside the application: every master x format x language x colour variant x
 * A/B variant x frame is drawn by the same renderer the export worker uses (headless Chromium, offline page) and
 * checked by the same Brand Check audit. Release criterion from the library: 16,480 renders, 0 failures,
 * lowest text contrast at least 4.5:1.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { applyDocument, library, newDocument, type FrameArgs, type Master } from '@md/creative-library';
import { FrameRenderer } from '../src/index.js';

let renderer: FrameRenderer;
beforeAll(async () => {
  renderer = await FrameRenderer.launch(process.env.PW_CHROMIUM_PATH);
});
afterAll(async () => {
  await renderer?.close();
});

function framesFor(m: Master): { args: FrameArgs; key: string }[] {
  const L = library();
  const out: { args: FrameArgs; key: string }[] = [];
  const colours = m.kit ? ['kit-light', 'kit-dark'] : ['light', 'navy'];
  const abs: (string | null)[] = (m.content.en.variants ?? []).length
    ? m.content.en.variants!.map((v) => v.key)
    : [null];
  for (const f of m.formats) {
    const fmt = L.meta.fm[f]!;
    for (const lang of m.langs)
      for (const variant of colours)
        for (const ab of abs) {
          const master = applyDocument(m, {
            ...newDocument(m, L.meta, { format: f, lang, variant: variant as never }),
            ab,
          });
          fmt.frames.forEach((_, i) =>
            out.push({
              key: `${m.id};${f};${lang};${variant};${ab ?? '-'};${i}`,
              args: {
                master,
                format: fmt,
                frame: i,
                lang,
                variant,
                photos: {},
                logoUrl: null,
                overlay: null,
                audit: true,
              },
            }),
          );
        }
  }
  return out;
}

it('every master renders in every size, language and variant with zero Brand Check failures', async () => {
  const t0 = Date.now();
  let runs = 0;
  let texts = 0;
  let minRatio = 99;
  const failing: string[] = [];
  for (const m of library().masters) {
    const list = framesFor(m);
    const results = await renderer.audit(list.map((x) => x.args));
    results.forEach((r, i) => {
      runs++;
      const a = r.audit!;
      texts += a.texts;
      if (a.texts) minRatio = Math.min(minRatio, a.min_ratio);
      const fails =
        a.contrast_fail +
        a.size_fail +
        a.arc_fail +
        a.safe_fail +
        a.overflow_fail +
        (r.log.includes('OVERFLOW') ? 1 : 0);
      if (fails) failing.push(`${list[i]!.key} ; ${a.issues.slice(0, 4).join(' | ')} ; ${r.log}`);
    });
  }
  const report = {
    masters: library().masters.length,
    runs,
    texts,
    fails: failing.length,
    minRatio: Math.round(minRatio * 100) / 100,
    seconds: Math.round((Date.now() - t0) / 1000),
    failing: failing.slice(0, 100),
  };
  if (process.env.AUDIT_REPORT) {
    mkdirSync(process.env.AUDIT_REPORT.replace(/\/[^/]+$/, ''), { recursive: true });
    writeFileSync(process.env.AUDIT_REPORT, JSON.stringify(report, null, 2));
  }
  expect(report.masters).toBe(220);
  expect(failing).toEqual([]);
  expect(runs).toBe(16_480);
  expect(minRatio).toBeGreaterThanOrEqual(4.5);
}, 3_600_000);
