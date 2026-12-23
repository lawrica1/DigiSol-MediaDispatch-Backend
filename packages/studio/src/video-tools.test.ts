import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { probe } from '@md/media';
import { encodePreset, finishMaster, joinClips, musicBed, stillToClip, withTmp } from './video-tools.js';
import { speak } from './voice.js';

const card = (color: string) =>
  sharp({ create: { width: 540, height: 960, channels: 3, background: color } })
    .png()
    .toBuffer();

describe('video assembly (FFmpeg)', () => {
  it('turns stills into clips, joins them with a crossfade, adds voice, ducked music and burned captions, then encodes presets', async () => {
    await withTmp(async (dir) => {
      const clips = [];
      for (const [i, c] of ['#3d3d7b', '#32a2db', '#20262e'].entries()) {
        const png = join(dir, `c${i}.png`);
        await writeFile(png, await card(c));
        const out = join(dir, `c${i}.mp4`);
        await stillToClip(png, out, 3, 540, 960);
        clips.push({ path: out, seconds: 3 });
      }
      const joined = join(dir, 'joined.mp4');
      const seconds = await joinClips(clips, joined, 0.4);
      expect(seconds).toBeCloseTo(8.2, 1);
      const voice = await speak(
        { sandbox: true },
        'sandbox',
        'Power, network or security failed again?',
        'en',
        'slt',
        dir,
        'v',
      );
      const master = await finishMaster({
        dir,
        video: joined,
        seconds,
        W: 540,
        H: 960,
        voice: voice!.path,
        music: 'calm',
        burnCaptions: true,
        cues: [
          { start: 0.1, end: 2.9, text: 'Power failed again?' },
          { start: 3, end: 6, text: 'Book a free site survey' },
        ],
      });
      const pm = await probe(master);
      expect(pm.hasAudio).toBe(true);
      expect((pm.durationMs ?? 0) / 1000).toBeCloseTo(seconds, 0);
      const ultra = await encodePreset(master, dir, 'ultra', null, 'test');
      expect(ultra.height).toBeLessThanOrEqual(480 * 2);
      expect(ultra.buffer.length).toBeGreaterThan(1000);
      const capped = await encodePreset(master, dir, 'lite', 0.5, 'cap');
      expect(capped.buffer.length).toBeLessThanOrEqual(0.5 * 1024 * 1024);
    });
  });
  it('makes royalty-free music beds of the requested length', async () => {
    await withTmp(async (dir) => {
      for (const k of ['calm', 'upbeat'] as const) {
        const out = join(dir, `${k}.wav`);
        await musicBed(k, 5, out);
        expect(((await probe(out)).durationMs ?? 0) / 1000).toBeCloseTo(5, 0);
      }
    });
  });
});
