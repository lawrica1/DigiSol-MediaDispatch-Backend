import { describe, expect, it } from 'vitest';
import {
  addCost,
  cost,
  IMAGE_PROVIDERS,
  SCENE_PROVIDERS,
  VOICE_PROVIDERS,
  withinBudget,
  XAF_PER_CREDIT,
} from './pricing.js';

describe('pricing', () => {
  it('prices per second, per 1,000 characters and per image in XAF and credits', () => {
    expect(cost(SCENE_PROVIDERS.seedance, 10, 600)).toEqual({ xaf: 900, credits: 90 });
    expect(cost(SCENE_PROVIDERS.ltx, 5, 600)).toEqual({ xaf: 120, credits: 12 });
    expect(cost(VOICE_PROVIDERS.elevenlabs, 0.5, 600)).toEqual({ xaf: 54, credits: 6 });
    expect(cost(IMAGE_PROVIDERS.flux, 4, 600)).toEqual({ xaf: 60, credits: 6 });
    expect(cost(SCENE_PROVIDERS.template, 60, 600)).toEqual({ xaf: 0, credits: 0 });
    expect(XAF_PER_CREDIT).toBe(10);
  });
  it('defaults to free or open providers and keeps paid ones off until the AI Gateway', () => {
    for (const p of [
      ...Object.values(SCENE_PROVIDERS),
      ...Object.values(VOICE_PROVIDERS),
      ...Object.values(IMAGE_PROVIDERS),
    ]) {
      if (p.paid) expect(p.live).toBe(false);
    }
    expect(SCENE_PROVIDERS.template.live).toBe(true);
  });
  it('adds costs and enforces the monthly budget', () => {
    expect(addCost({ xaf: 10, credits: 1 }, { xaf: 25, credits: 3 })).toEqual({ xaf: 35, credits: 4 });
    expect(withinBudget(49_000, 900, 50_000)).toEqual({ ok: true, leftXaf: 1000, needXaf: 900 });
    expect(withinBudget(49_500, 900, 50_000).ok).toBe(false);
    expect(withinBudget(60_000, 0, 50_000)).toEqual({ ok: true, leftXaf: 0, needXaf: 0 });
  });
});
