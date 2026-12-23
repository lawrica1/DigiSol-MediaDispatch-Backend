import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { speak, voiceTrack } from './voice.js';

function wav(seconds: number): Buffer {
  const rate = 16000,
    n = Math.round(rate * seconds),
    b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + n * 2, 4);
  b.write('WAVE', 8);
  b.write('fmt ', 12);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++)
    b.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate)), 44 + i * 2);
  return b;
}

let dir = '';
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'voice-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('voice-over', () => {
  it('returns no voice for "none", empty text, or a language the sandbox voice cannot speak', async () => {
    expect(await speak({ sandbox: true }, 'none', 'Hello', 'en', 'x', dir, 'a')).toBeNull();
    expect(await speak({ sandbox: true }, 'sandbox', '  ', 'en', 'x', dir, 'a')).toBeNull();
    expect(await speak({ sandbox: true }, 'sandbox', 'Bonjour', 'fr', 'x', dir, 'a')).toBeNull();
    expect(await speak({ sandbox: false }, 'local', 'Hello', 'en', 'x', dir, 'a')).toBeNull();
    expect(await speak({ sandbox: true }, 'elevenlabs', 'Hello', 'en', 'x', dir, 'a')).toBeNull();
  });
  it('calls the self-hosted voice service and checks it returned a WAV', async () => {
    const calls: { url: string; body: unknown }[] = [];
    const ok = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(new Uint8Array(wav(1.5)), {
        status: 200,
        headers: { 'content-type': 'audio/wav' },
      });
    }) as unknown as typeof fetch;
    const clip = await speak(
      { sandbox: false, url: 'http://tts.internal/speak' },
      'local',
      'Book a free site survey',
      'fr',
      'siwis',
      dir,
      'l1',
      ok,
    );
    expect(clip?.seconds).toBeCloseTo(1.5, 1);
    expect(calls[0]).toEqual({
      url: 'http://tts.internal/speak',
      body: { text: 'Book a free site survey', voice: 'siwis', lang: 'fr' },
    });
    const bad = (async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch;
    await expect(
      speak({ sandbox: false, url: 'http://t' }, 'local', 'Hi', 'en', 'v', dir, 'l2', bad),
    ).rejects.toThrow(/WAV/);
    const err = (async () => new Response('no', { status: 503 })) as unknown as typeof fetch;
    await expect(
      speak({ sandbox: false, url: 'http://t' }, 'local', 'Hi', 'en', 'v', dir, 'l3', err),
    ).rejects.toThrow(/503/);
  });
  it('speaks English with the sandbox voice and places clips on one track', async () => {
    const a = await speak(
      { sandbox: true },
      'sandbox',
      'Power failed again? [PRICE]',
      'en',
      'slt',
      dir,
      's1',
    );
    expect(a!.seconds).toBeGreaterThan(0.5);
    const out = await voiceTrack(
      [
        { clip: a!, at: 0 },
        { clip: a!, at: 3 },
      ],
      8,
      join(dir, 'track.wav'),
    );
    expect(out).toBe(join(dir, 'track.wav'));
    expect(await voiceTrack([], 8, join(dir, 'none.wav'))).toBeNull();
  });
});
