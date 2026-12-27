import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probe, run, ssim } from '@md/media';
import { toSrt, VIDEO, videoArgs, type Cue, type Preset } from '@md/creative-library';
import { captionFontsDir } from './fonts.js';

export async function withTmp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'md-r-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Escapes a path for an FFmpeg filter argument (inside single quotes). */
export const fpath = (p: string) => p.replace(/\\/g, '/').replace(/'/g, "'\\''").replace(/:/g, '\\:');

/**
 * A still frame as a clip with a slow push-in (Ken Burns), at 25 fps. Used for template video frames and template
 * scenes in Video Studio. Output: H.264 yuv420p, no audio.
 */
export async function stillToClip(
  png: string,
  out: string,
  seconds: number,
  W: number,
  H: number,
  zoom = 0.06,
): Promise<void> {
  const frames = Math.max(1, Math.round(seconds * 25));
  const z = `min(1+${zoom}*on/${frames},1+${zoom})`;
  await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-y',
      '-loop',
      '1',
      '-i',
      png,
      '-vf',
      `scale=${W * 2}:${H * 2}:flags=lanczos,zoompan=z='${z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${W}x${H}:fps=25,format=yuv420p`,
      '-frames:v',
      String(frames),
      '-c:v',
      'libx264',
      '-preset',
      'medium',
      '-crf',
      '16',
      '-pix_fmt',
      'yuv420p',
      out,
    ],
    { timeoutMs: 600_000 },
  );
}

/** Joins clips with short cross-fades (or hard cuts). All clips share size and frame rate. */
export async function joinClips(
  clips: { path: string; seconds: number }[],
  out: string,
  fade = 0.4,
): Promise<number> {
  if (clips.length === 1) {
    await run('ffmpeg', ['-v', 'error', '-y', '-i', clips[0]!.path, '-c', 'copy', out]);
    return clips[0]!.seconds;
  }
  const inputs = clips.flatMap((c) => ['-i', c.path]);
  if (fade <= 0) {
    const f = clips.map((_, i) => `[${i}:v]`).join('') + `concat=n=${clips.length}:v=1:a=0[v]`;
    await run(
      'ffmpeg',
      [
        '-v',
        'error',
        '-y',
        ...inputs,
        '-filter_complex',
        f,
        '-map',
        '[v]',
        '-c:v',
        'libx264',
        '-crf',
        '16',
        '-pix_fmt',
        'yuv420p',
        out,
      ],
      { timeoutMs: 900_000 },
    );
    return clips.reduce((s, c) => s + c.seconds, 0);
  }
  let chain = '';
  let prev = '[0:v]';
  let t = clips[0]!.seconds;
  for (let i = 1; i < clips.length; i++) {
    const label = i === clips.length - 1 ? '[v]' : `[x${i}]`;
    chain += `${prev}[${i}:v]xfade=transition=fade:duration=${fade}:offset=${(t - fade).toFixed(3)}${label};`;
    prev = label;
    t += clips[i]!.seconds - fade;
  }
  await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-y',
      ...inputs,
      '-filter_complex',
      chain.replace(/;$/, ''),
      '-map',
      '[v]',
      '-c:v',
      'libx264',
      '-crf',
      '16',
      '-pix_fmt',
      'yuv420p',
      out,
    ],
    { timeoutMs: 900_000 },
  );
  return t;
}

/** Original, royalty-free music beds made by FFmpeg (soft chords); no licence to track. Real tracks can be uploaded. */
export const MUSIC_BEDS = {
  calm: 'Calm (soft chords)',
  upbeat: 'Upbeat (pulse)',
} as const;
export type MusicBed = keyof typeof MUSIC_BEDS;

export async function musicBed(kind: MusicBed, seconds: number, out: string): Promise<void> {
  const expr =
    kind === 'calm'
      ? `0.10*sin(2*PI*220*t)+0.07*sin(2*PI*277.18*t)+0.06*sin(2*PI*329.63*t)`
      : `(0.09*sin(2*PI*196*t)+0.06*sin(2*PI*246.94*t)+0.05*sin(2*PI*293.66*t))*(0.6+0.4*abs(sin(2*PI*2*t)))`;
  await run('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `aevalsrc='${expr}':s=48000:d=${seconds.toFixed(2)}`,
    '-af',
    `afade=t=in:d=1.5,afade=t=out:st=${Math.max(0, seconds - 2).toFixed(2)}:d=2`,
    '-c:a',
    'pcm_s16le',
    out,
  ]);
}

/**
 * Adds sound and captions to a silent master: voice (optional), music bed under the voice (ducked by sidechain
 * compression), loudness normalised to -16 LUFS for social platforms, captions burned in with IBM Plex Sans on a
 * navy box (safe for muted autoplay). Returns the final master path.
 */
export async function finishMaster(p: {
  dir: string;
  video: string;
  seconds: number;
  voice: string | null;
  music: MusicBed | null;
  cues: Cue[];
  burnCaptions: boolean;
  W: number;
  H: number;
}): Promise<string> {
  const out = join(p.dir, 'master.mp4');
  const args = ['-v', 'error', '-y', '-i', p.video];
  let filter = '';
  let vmap = '0:v';
  if (p.burnCaptions && p.cues.length) {
    const srt = join(p.dir, 'captions.srt');
    await writeFile(srt, toSrt(p.cues));
    const size = Math.round(Math.min(p.W, p.H) * 0.045);
    // ASS sizes are relative to a 384x288 play resolution: scale the pixel size accordingly.
    const assSize = Math.max(10, Math.round((size * 288) / p.H));
    const margin = Math.round(288 * 0.1);
    filter += `[0:v]subtitles='${fpath(srt)}':fontsdir='${fpath(captionFontsDir())}':force_style='FontName=IBM Plex Sans,FontSize=${assSize},Bold=1,PrimaryColour=&H00FFFFFF,BackColour=&H007B3D3D,BorderStyle=3,Outline=6,Shadow=0,MarginV=${margin}'[v];`;
    vmap = '[v]';
  }
  const audio: string[] = [];
  let n = 1;
  if (p.voice) {
    args.push('-i', p.voice);
    audio.push(
      `[${n}:a]aresample=48000,apad=whole_dur=${p.seconds.toFixed(2)}${p.music ? ',asplit=2[voice][vkey]' : '[voice]'}`,
    );
    n++;
  }
  if (p.music) {
    const bed = join(p.dir, 'music.wav');
    await musicBed(p.music, p.seconds, bed);
    args.push('-i', bed);
    audio.push(`[${n}:a]aresample=48000,volume=0.6[music]`);
  }
  let amap: string | null = null;
  if (p.voice && p.music) {
    filter += `${audio.join(';')};[music][vkey]sidechaincompress=threshold=0.05:ratio=8:attack=20:release=400[duck];[duck][voice]amix=inputs=2:duration=first:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11[a]`;
    amap = '[a]';
  } else if (p.voice || p.music) {
    filter += `${audio.join(';')};[${p.voice ? 'voice' : 'music'}]loudnorm=I=-16:TP=-1.5:LRA=11[a]`;
    amap = '[a]';
  }
  filter = filter.replace(/;$/, '');
  if (filter) args.push('-filter_complex', filter);
  args.push('-map', vmap);
  if (amap) args.push('-map', amap, '-c:a', 'aac', '-b:a', '192k', '-ar', '48000');
  args.push(
    '-t',
    p.seconds.toFixed(2),
    '-c:v',
    'libx264',
    '-preset',
    'medium',
    '-crf',
    '17',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    out,
  );
  await run('ffmpeg', args, { timeoutMs: 1_200_000 });
  return out;
}

export interface EncodedVideo {
  buffer: Buffer;
  width: number;
  height: number;
  durationMs: number | null;
  ssim: number | null;
  warning: string | null;
  mode: string;
}

/** One low-bandwidth preset from the master, with the Phase 5 quality floor (warning only, CVO Option A). */
export async function encodePreset(
  master: string,
  dir: string,
  preset: Preset,
  targetMb: number | null,
  name: string,
): Promise<EncodedVideo> {
  const m = await probe(master);
  const out = join(dir, `${name}.${preset}.mp4`);
  const plan = videoArgs({
    src: master,
    out,
    preset,
    width: m.width ?? 1080,
    height: m.height ?? 1920,
    durationS: (m.durationMs ?? 1000) / 1000,
    targetMb,
    passlog: join(dir, `${name}.${preset}.log`),
    hasAudio: m.hasAudio,
  });
  if (plan.pass1) await run('ffmpeg', plan.pass1, { timeoutMs: 1_200_000 });
  await run('ffmpeg', plan.args, { timeoutMs: 1_200_000 });
  const score = await ssim(out, master, m.width ?? plan.width, m.height ?? plan.height).catch(() => null);
  const floor = VIDEO[preset].floor;
  const warning =
    plan.warning ??
    (score != null && score < floor
      ? `Quality ${score.toFixed(3)} is below the ${floor} floor for ${preset}: fast motion, noise or fine texture. The file is still usable; consider Standard for this video.`
      : null);
  const pr = await probe(out);
  return {
    buffer: await readFile(out),
    width: plan.width,
    height: plan.height,
    durationMs: pr.durationMs,
    ssim: score,
    warning,
    mode: plan.mode,
  };
}
