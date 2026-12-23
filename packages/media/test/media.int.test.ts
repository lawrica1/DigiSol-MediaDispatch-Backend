import { Readable } from 'node:stream';
import { beforeAll, describe, expect, it } from 'vitest';
import { ClamdScanner, S3Storage } from '../src/index.js';

/** Real services: SeaweedFS (S3 API, stands in for Cloudflare R2) and ClamAV clamd (see infra/docker-compose.dev.yml). */
const storage = new S3Storage({
  endpoint: process.env.TEST_S3_ENDPOINT ?? 'http://localhost:8333',
  bucket: process.env.TEST_S3_BUCKET ?? 'md-test',
  accessKeyId: process.env.TEST_S3_ACCESS_KEY ?? 'mddevaccess',
  secretAccessKey: process.env.TEST_S3_SECRET_KEY ?? 'mddevsecret-not-for-production',
});
const clamd = new ClamdScanner(
  process.env.TEST_CLAMD_HOST ?? 'localhost',
  Number(process.env.TEST_CLAMD_PORT ?? 3310),
);
const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

beforeAll(async () => {
  await storage.ensureBucket();
});

describe('S3 storage (R2 compatible)', () => {
  it('accepts a presigned upload only with the signed type and size', async () => {
    const body = Buffer.from('hello media');
    const url = await storage.presignPut('quarantine/t/a', {
      contentType: 'image/png',
      contentLength: body.length,
    });
    const wrongType = await fetch(url, { method: 'PUT', body, headers: { 'content-type': 'text/html' } });
    expect(wrongType.ok).toBe(false);
    const bigger = Buffer.concat([body, Buffer.from('!')]);
    const wrongSize = await fetch(url, {
      method: 'PUT',
      body: bigger,
      headers: { 'content-type': 'image/png' },
    }).catch(() => null);
    expect(wrongSize?.ok ?? false).toBe(false);
    const ok = await fetch(url, { method: 'PUT', body, headers: { 'content-type': 'image/png' } });
    expect(ok.status).toBe(200);
    expect(await storage.head('quarantine/t/a')).toEqual({ size: body.length, contentType: 'image/png' });
  });

  it('copies, reads through presigned GETs and deletes', async () => {
    await storage.put('media/t/w/x.txt', Buffer.from('abc'), 'text/plain');
    await storage.copy('media/t/w/x.txt', 'media/t/w/y.txt');
    expect((await storage.head('media/t/w/y.txt'))?.size).toBe(3);
    const get = await fetch(await storage.presignGet('media/t/w/y.txt', { filename: 'Report "Q1".txt' }));
    expect(await get.text()).toBe('abc');
    expect(get.headers.get('content-disposition')).toContain('Report_Q1_.txt');
    expect((await storage.getBuffer('media/t/w/x.txt', 10)).toString()).toBe('abc');
    await expect(storage.getBuffer('media/t/w/x.txt', 2)).rejects.toThrow(/larger/);
    await storage.delete('media/t/w/x.txt');
    expect(await storage.head('media/t/w/x.txt')).toBeNull();
    const tampered = (await storage.presignGet('media/t/w/y.txt')).replace('y.txt', 'z.txt');
    expect((await fetch(tampered)).ok).toBe(false);
  });
});

describe('ClamAV (clamd INSTREAM)', () => {
  it('answers PING and finds the EICAR test file in a buffer and in a stream', async () => {
    expect(await clamd.ping()).toBe(true);
    expect(await clamd.scan(Buffer.from(EICAR))).toEqual({ clean: false, detail: 'Eicar-Test-Signature' });
    expect(
      await clamd.scan(Readable.from([Buffer.from(EICAR.slice(0, 20)), Buffer.from(EICAR.slice(20))])),
    ).toMatchObject({ clean: false });
    expect(await clamd.scan(Buffer.alloc(200_000, 7))).toEqual({ clean: true, detail: null });
  });

  it('fails closed when clamd is unreachable', async () => {
    await expect(new ClamdScanner('localhost', 1, 2000).scan(Buffer.from('x'))).rejects.toThrow();
    expect(await new ClamdScanner('localhost', 1).ping()).toBe(false);
  });
});
