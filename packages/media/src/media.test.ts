import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cleanName,
  ContentCredentials,
  encodeToBudget,
  FakeScanner,
  imageSize,
  kindOfDeclared,
  MAX_BYTES,
  MemoryStorage,
  normaliseImage,
  probe,
  readSourceType,
  run,
  sniff,
  ssim,
  thumbnail,
} from './index.js';

let dir = '';
let jpeg: Buffer;
let png: Buffer;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'md-media-'));
  // a 1200x800 test image with EXIF (orientation + GPS-like fields are removed by normalisation)
  jpeg = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#3d3d7b' } })
    .composite([
      {
        input: Buffer.from(
          '<svg width="600" height="400"><circle cx="300" cy="200" r="150" fill="#70c7e9"/></svg>',
        ),
      },
    ])
    .withMetadata({ orientation: 6 })
    .withExifMerge({ IFD0: { Copyright: 'test' } })
    .jpeg({ quality: 90 })
    .toBuffer();
  png = await sharp(jpeg).png().toBuffer();
});
afterAll(async () => rm(dir, { recursive: true, force: true }));

describe('upload policy', () => {
  it('sniffs real types and ignores the declared name', async () => {
    expect(await sniff(jpeg)).toMatchObject({ mime: 'image/jpeg', kind: 'image' });
    expect(await sniff(png)).toMatchObject({ mime: 'image/png', ext: 'png' });
    expect(
      await sniff(Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>')),
    ).toMatchObject({
      mime: 'image/svg+xml',
      ext: 'png',
    });
    expect(await sniff(Buffer.from('MZ\x90\x00 not an image'))).toBeNull();
    expect(await sniff(Buffer.from('#!/bin/sh\nrm -rf /'))).toBeNull();
    expect(await sniff(Buffer.from('%PDF-1.7\n'))).toMatchObject({ kind: 'document' });
    expect(kindOfDeclared('video/mp4')).toBe('video');
    expect(kindOfDeclared('application/x-msdownload')).toBeNull();
    expect(MAX_BYTES.video).toBeGreaterThan(MAX_BYTES.image);
  });

  it('keeps original names safe for display', () => {
    expect(cleanName('../../etc/passwd')).toBe('passwd');
    expect(cleanName('C:\\Users\\a\\photo<1>.jpg')).toBe('photo1.jpg');
    expect(cleanName('')).toBe('file');
    expect(cleanName('a'.repeat(400))).toHaveLength(160);
  });
});

describe('images', () => {
  it('normalises orientation and strips metadata, turns SVG into PNG', async () => {
    const n = await normaliseImage(jpeg, 'image/jpeg');
    expect(n).toMatchObject({ mime: 'image/jpeg', ext: 'jpg', width: 800, height: 1200 });
    const meta = await sharp(n.buffer).metadata();
    expect(meta.exif).toBeUndefined();
    expect(meta.orientation).toBeUndefined();
    const svg = await normaliseImage(
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="49"><script>alert(1)</script><rect width="96" height="49" fill="#3d3d7b"/></svg>',
      ),
      'image/svg+xml',
    );
    expect(svg).toMatchObject({ mime: 'image/png', width: 2000 });
    expect(svg.buffer.toString('latin1')).not.toContain('<script>');
    expect((await normaliseImage(png, 'image/png')).mime).toBe('image/png');
    expect((await normaliseImage(await sharp(jpeg).webp().toBuffer(), 'image/webp')).ext).toBe('webp');
  });

  it('makes thumbnails and encodes to a size budget', async () => {
    const t = await thumbnail(jpeg);
    expect((await imageSize(t)).width).toBeLessThanOrEqual(480);
    const full = await encodeToBudget(png, 'webp', null);
    expect(full.fitted).toBe(true);
    const lite = await encodeToBudget(png, 'jpg', 30);
    expect(lite.kb).toBeLessThanOrEqual(30);
    expect(lite.fitted).toBe(true);
    const tiny = await encodeToBudget(png, 'webp', 0.05);
    expect(tiny.fitted).toBe(false);
    const p = await encodeToBudget(png, 'png', null);
    expect(p.quality).toBeNull();
    const half = await encodeToBudget(png, 'png', 500, 0.5);
    expect((await imageSize(half.buffer)).width).toBe(600);
  });
});

describe('FFmpeg', () => {
  it('probes, measures SSIM and reports failures without a shell', async () => {
    const src = join(dir, 'src.mp4');
    await run('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=25',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440',
      '-t',
      '2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      src,
    ]);
    const p = await probe(src);
    expect(p).toMatchObject({ width: 640, height: 360, hasAudio: true, hasVideo: true, vcodec: 'h264' });
    expect(p.durationMs).toBeGreaterThan(1900);
    expect(await ssim(src, src, 640, 360)).toBeGreaterThan(0.99);
    await expect(
      run('ffmpeg', ['-v', 'error', '-i', join(dir, 'missing; rm -rf /.mp4'), '-f', 'null', '-']),
    ).rejects.toThrow(/ffmpeg failed/);
    const piped = await run(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'stream=width', '-of', 'csv=p=0', '-i', 'pipe:0'],
      { input: await readFile(src) },
    );
    expect(piped.stdout.toString()).toContain('640');
  });
});

describe('content credentials (C2PA)', () => {
  it('signs AI images and videos and the manifest reads back as AI-generated', async () => {
    const cc = await ContentCredentials.development();
    const signed = await cc.signBuffer(await sharp(jpeg).jpeg().toBuffer(), 'image/jpeg', {
      title: 'ai.jpg',
      source: 'ai',
      softwareAgent: 'sandbox',
    });
    expect(await readSourceType(signed, 'image/jpeg')).toMatch(/trainedAlgorithmicMedia$/);
    expect(await readSourceType(jpeg, 'image/jpeg')).toBeNull();
    const webp = await cc.signBuffer(await sharp(jpeg).webp().toBuffer(), 'image/webp', {
      title: 'ai.webp',
      source: 'composite',
      softwareAgent: 'x',
    });
    expect(await readSourceType(webp, 'image/webp')).toMatch(/compositeWithTrainedAlgorithmicMedia$/);
    const mp4 = join(dir, 'v.mp4');
    await run('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x240:rate=25',
      '-t',
      '1',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      mp4,
    ]);
    await cc.signFile(mp4, join(dir, 'v.signed.mp4'), {
      title: 'v.mp4',
      source: 'ai',
      softwareAgent: 'sandbox',
    });
    expect(await readSourceType(await readFile(join(dir, 'v.signed.mp4')), 'video/mp4')).toMatch(
      /trainedAlgorithmicMedia$/,
    );
    expect((await probe(join(dir, 'v.signed.mp4'))).hasVideo).toBe(true);
  });
});

describe('test doubles', () => {
  it('memory storage and fake scanner behave like the real ones', async () => {
    const s = new MemoryStorage();
    await s.put('a/b', Buffer.from('hello'), 'text/plain');
    expect(await s.head('a/b')).toEqual({ size: 5, contentType: 'text/plain' });
    await s.copy('a/b', 'c/d');
    expect((await s.head('c/d'))?.contentType).toBe('text/plain');
    await expect(s.getBuffer('a/b', 2)).rejects.toThrow(/larger/);
    expect(await s.presignPut('k', { contentType: 'image/png', contentLength: 3 })).toContain('len=3');
    expect(await s.presignGet('k')).toContain('get');
    const chunks: Buffer[] = [];
    for await (const c of await s.getStream('a/b')) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe('hello');
    await s.delete('a/b');
    expect(await s.head('a/b')).toBeNull();
    await expect(s.getBuffer('zz', 9)).rejects.toThrow(/no object/);
    await expect(s.copy('zz', 'y')).rejects.toThrow(/no object/);
    const f = new FakeScanner();
    expect(
      await f.scan(Buffer.from('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*')),
    ).toEqual({ clean: false, detail: 'Eicar-Test-Signature' });
    expect(await f.scan(Readable.from([Buffer.from('fine')]))).toEqual({ clean: true, detail: null });
  });
});
