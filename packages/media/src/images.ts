import sharp, { type Sharp } from 'sharp';

sharp.cache(false);
// Decompression-bomb guard: refuse images above 100 megapixels.
const LIMIT = { limitInputPixels: 100_000_000 };

export interface NormalisedImage {
  buffer: Buffer;
  mime: string;
  ext: string;
  width: number;
  height: number;
}

/**
 * Normalises an uploaded image: applies EXIF orientation, removes metadata (GPS location, camera serials: personal
 * data under Law 2024/017 and GDPR) while keeping the colour profile, and turns SVG into PNG (2000 px wide) so no
 * script inside an SVG can ever reach a page.
 */
export async function normaliseImage(input: Buffer, mime: string): Promise<NormalisedImage> {
  if (mime === 'image/svg+xml') {
    const img = sharp(input, { ...LIMIT, density: 300 }).resize({ width: 2000, withoutEnlargement: false });
    const { data, info } = await img.png({ compressionLevel: 9 }).toBuffer({ resolveWithObject: true });
    return { buffer: data, mime: 'image/png', ext: 'png', width: info.width, height: info.height };
  }
  const base = sharp(input, LIMIT).rotate().keepIccProfile();
  const out =
    mime === 'image/png'
      ? base.png({ compressionLevel: 9 })
      : mime === 'image/webp'
        ? base.webp({ quality: 92 })
        : base.jpeg({ quality: 92, mozjpeg: true });
  const { data, info } = await out.toBuffer({ resolveWithObject: true });
  const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
  return {
    buffer: data,
    mime: mime === 'image/png' || mime === 'image/webp' ? mime : 'image/jpeg',
    ext,
    width: info.width,
    height: info.height,
  };
}

export async function thumbnail(input: Buffer, size = 480): Promise<Buffer> {
  return sharp(input, LIMIT)
    .rotate()
    .resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 78 })
    .toBuffer();
}

export type ImageFormat = 'webp' | 'jpg' | 'png';

export interface Encoded {
  buffer: Buffer;
  quality: number | null;
  kb: number;
  fitted: boolean;
}

function encoder(img: Sharp, fmt: ImageFormat, q: number): Sharp {
  if (fmt === 'webp') return img.webp({ quality: q, effort: 5 });
  if (fmt === 'jpg')
    return img.jpeg({ quality: q, mozjpeg: true, chromaSubsampling: q >= 90 ? '4:4:4' : '4:2:0' });
  return img.png({ compressionLevel: 9, palette: q < 100, quality: q });
}

/**
 * Encodes a rendered frame to a size budget: binary search on quality (35..95). When even the lowest quality is over
 * budget the frame is scaled down in 10% steps (to at most 50%) and `fitted` stays true only if it lands under.
 */
export async function encodeToBudget(
  png: Buffer,
  fmt: ImageFormat,
  maxKb: number | null,
  scale = 1,
): Promise<Encoded> {
  const meta = await sharp(png, LIMIT).metadata();
  const w = Math.max(1, Math.round((meta.width ?? 1) * scale));
  const make = (q: number, k = 1) =>
    encoder(
      sharp(png, LIMIT)
        .resize({ width: Math.max(1, Math.round(w * k)) })
        .flatten(fmt === 'jpg' ? { background: '#ffffff' } : false),
      fmt,
      q,
    ).toBuffer();
  if (maxKb == null) {
    const b = await make(fmt === 'png' ? 100 : 92);
    return { buffer: b, quality: fmt === 'png' ? null : 92, kb: b.length / 1024, fitted: true };
  }
  // Never above the Standard quality (92): a lighter preset must not come out heavier than Standard.
  for (const k of [1, 0.9, 0.8, 0.7, 0.6, 0.5]) {
    let lo = 35;
    let hi = 92;
    let best: Buffer | null = null;
    let bestQ = lo;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const b = await make(mid, k);
      if (b.length / 1024 <= maxKb) {
        best = b;
        bestQ = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    if (best) return { buffer: best, quality: bestQ, kb: best.length / 1024, fitted: true };
  }
  const b = await make(35, 0.5);
  return { buffer: b, quality: 35, kb: b.length / 1024, fitted: b.length / 1024 <= maxKb };
}

export async function imageSize(buf: Buffer): Promise<{ width: number; height: number }> {
  const m = await sharp(buf, LIMIT).metadata();
  return { width: m.width ?? 0, height: m.height ?? 0 };
}
