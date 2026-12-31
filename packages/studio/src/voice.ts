import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { probe, run } from '@md/media';
import type { TtsConfig } from './deps.js';
import type { VoiceProvider } from './pricing.js';
import { fpath } from './video-tools.js';

export interface VoiceClip {
  path: string;
  seconds: number;
}

/**
 * Voice-over for one line. "local" calls DigiSol's self-hosted Piper/Kokoro service (TTS_URL: POST JSON
 * {text, voice, lang} -> audio/wav); "sandbox" uses FFmpeg's flite voice (English only) for development and tests.
 * Paid voices (ElevenLabs) arrive with the AI Gateway in 3.5. Returns null when no voice is available for the
 * language, and the video keeps its captions.
 */
export async function speak(
  cfg: TtsConfig,
  provider: VoiceProvider,
  text: string,
  lang: string,
  voice: string,
  dir: string,
  name: string,
  fetchFn: typeof fetch = fetch,
): Promise<VoiceClip | null> {
  const out = join(dir, `${name}.wav`);
  if (provider === 'none' || !text.trim()) return null;
  if (provider === 'sandbox') {
    if (!cfg.sandbox || lang !== 'en') return null;
    const txt = join(dir, `${name}.txt`);
    await writeFile(txt, text.replace(/\[[^\]]*\]/g, '').slice(0, 600));
    await run('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `flite=textfile='${fpath(txt)}':voice=slt`,
      '-ar',
      '48000',
      '-ac',
      '1',
      out,
    ]);
  } else if (provider === 'local') {
    if (!cfg.url) return null;
    const res = await fetchFn(cfg.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'audio/wav' },
      body: JSON.stringify({ text: text.slice(0, 1200), voice, lang }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`voice service answered HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF')
      throw new Error('voice service did not return a WAV file');
    await writeFile(out, buf);
  } else return null;
  const p = await probe(out);
  return { path: out, seconds: (p.durationMs ?? 0) / 1000 };
}

/** Places voice clips at their scene start times on one track of `seconds` length. */
export async function voiceTrack(
  clips: { clip: VoiceClip; at: number }[],
  seconds: number,
  out: string,
): Promise<string | null> {
  if (!clips.length) return null;
  const inputs = clips.flatMap((c) => ['-i', c.clip.path]);
  const delayed = clips
    .map((c, i) => `[${i}:a]aresample=48000,adelay=${Math.round(c.at * 1000)}:all=1[d${i}]`)
    .join(';');
  const mix = `${clips.map((_, i) => `[d${i}]`).join('')}amix=inputs=${clips.length}:duration=longest:normalize=0,apad=whole_dur=${seconds.toFixed(2)},atrim=0:${seconds.toFixed(2)}[a]`;
  await run('ffmpeg', [
    '-v',
    'error',
    '-y',
    ...inputs,
    '-filter_complex',
    `${delayed};${mix}`,
    '-map',
    '[a]',
    '-c:a',
    'pcm_s16le',
    out,
  ]);
  return out;
}
