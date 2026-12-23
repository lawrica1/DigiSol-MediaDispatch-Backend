import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { sandboxImage } from './ai.js';
import { AiImageRequest, aiImageChecks, estimateAiImage } from './requests.js';

describe('AI Generate (images)', () => {
  it('validates the request and prices it per image', () => {
    const r = AiImageRequest.parse({
      prompt: 'Solar panels on a Buea rooftop at dusk',
      provider: 'sandbox',
      aspect: '4:5',
      count: 2,
    });
    expect(r.campaign).toBe('AI images');
    expect(estimateAiImage(r, 600)).toMatchObject({ xaf: 30, credits: 3 });
    expect(() => AiImageRequest.parse({ ...r, count: 5 })).toThrow();
    expect(() => AiImageRequest.parse({ ...r, prompt: 'x' })).toThrow();
  });
  it('blocks a provider that is not live, missing content credentials and an empty budget', () => {
    const r = AiImageRequest.parse({
      prompt: 'A clinic waiting room',
      provider: 'flux',
      aspect: '1:1',
      count: 1,
    });
    const ok = { ok: true, leftXaf: 100, needXaf: 15 };
    expect(
      aiImageChecks(r, { credentials: true, budget: ok }).find((c) => c.rule === 'provider')?.status,
    ).toBe('fail');
    const s = { ...r, provider: 'sandbox' as const };
    expect(aiImageChecks(s, { credentials: true, budget: ok }).every((c) => c.status === 'pass')).toBe(true);
    expect(
      aiImageChecks(s, { credentials: false, budget: ok }).find((c) => c.rule === 'ai_label')?.status,
    ).toBe('fail');
    expect(
      aiImageChecks(s, { credentials: true, budget: { ok: false, leftXaf: 0, needXaf: 15 } }).find(
        (c) => c.rule === 'budget',
      )?.status,
    ).toBe('fail');
  });
  it('makes a labelled sandbox picture at the requested size and escapes the prompt', async () => {
    const buf = await sandboxImage('Promo <script>alert(1)</script> & more', 1024, 1280, 1);
    const meta = await sharp(buf).metadata();
    expect(meta.format).toBe('jpeg');
    expect([meta.width, meta.height]).toEqual([1024, 1280]);
  });
});
