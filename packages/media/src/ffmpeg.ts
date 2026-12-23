import { spawn } from 'node:child_process';

/**
 * Runs ffmpeg/ffprobe with an argument array (never a shell), a time limit and a cap on captured stderr.
 * FFMPEG_PATH / FFPROBE_PATH override the binaries (production image pins FFmpeg 8.1).
 */
export function run(
  bin: 'ffmpeg' | 'ffprobe',
  args: string[],
  opts: { timeoutMs?: number; input?: Buffer } = {},
): Promise<{ stdout: Buffer; stderr: string }> {
  const exe =
    bin === 'ffmpeg' ? (process.env.FFMPEG_PATH ?? 'ffmpeg') : (process.env.FFPROBE_PATH ?? 'ffprobe');
  return new Promise((resolve, reject) => {
    const p = spawn(exe, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    const timer = setTimeout(() => p.kill('SIGKILL'), opts.timeoutMs ?? 600_000);
    p.stdout.on('data', (d: Buffer) => out.push(d));
    p.stderr.on('data', (d: Buffer) => {
      if (err.length < 8000) err += d.toString();
    });
    p.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout: Buffer.concat(out), stderr: err });
      else
        reject(
          new Error(`${bin} failed (${signal ?? code}): ${err.trim().split('\n').slice(-3).join(' | ')}`),
        );
    });
    if (opts.input) p.stdin.end(opts.input);
    else p.stdin.end();
  });
}

export interface Probe {
  width: number | null;
  height: number | null;
  durationMs: number | null;
  hasAudio: boolean;
  hasVideo: boolean;
  vcodec: string | null;
  profile: string | null;
  bframes: number | null;
  bitrateKbps: number | null;
  size: number | null;
}

export async function probe(path: string): Promise<Probe> {
  const { stdout } = await run(
    'ffprobe',
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path],
    {
      timeoutMs: 60_000,
    },
  );
  const j = JSON.parse(stdout.toString()) as {
    streams?: {
      codec_type: string;
      width?: number;
      height?: number;
      codec_name?: string;
      profile?: string;
      has_b_frames?: number;
    }[];
    format?: { duration?: string; bit_rate?: string; size?: string };
  };
  const v = j.streams?.find((s) => s.codec_type === 'video');
  const a = j.streams?.find((s) => s.codec_type === 'audio');
  const dur = j.format?.duration ? Math.round(Number(j.format.duration) * 1000) : null;
  return {
    width: v?.width ?? null,
    height: v?.height ?? null,
    durationMs: Number.isFinite(dur) ? dur : null,
    hasAudio: !!a,
    hasVideo: !!v,
    vcodec: v?.codec_name ?? null,
    profile: v?.profile ?? null,
    bframes: v?.has_b_frames ?? null,
    bitrateKbps: j.format?.bit_rate ? Math.round(Number(j.format.bit_rate) / 1000) : null,
    size: j.format?.size ? Number(j.format.size) : null,
  };
}

/** Average SSIM of `distorted` against `reference` (scaled to the reference size). */
export async function ssim(
  distorted: string,
  reference: string,
  w: number,
  h: number,
): Promise<number | null> {
  const { stderr } = await run(
    'ffmpeg',
    [
      '-v',
      'info',
      '-i',
      distorted,
      '-i',
      reference,
      '-lavfi',
      `[0:v]scale=${w}:${h}:flags=bicubic[a];[a][1:v]ssim`,
      '-f',
      'null',
      '-',
    ],
    { timeoutMs: 600_000 },
  );
  const m = /All:([0-9.]+)/.exec(stderr);
  return m ? Number(m[1]) : null;
}
