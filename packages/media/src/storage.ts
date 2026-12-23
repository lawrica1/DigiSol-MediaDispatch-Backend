import {
  CopyObjectCommand,
  CreateBucketCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'node:stream';

/**
 * Object storage. Production: Cloudflare R2 (S3 API). Development and tests: SeaweedFS (S3 compatible).
 * Keys: quarantine/<tenant>/<asset> (uploads before the scan), media/<tenant>/<workspace>/<asset>.<ext>,
 * thumbs/..., exports/... . Nothing is public: every read is a short-lived presigned GET.
 */
export interface Storage {
  presignPut(
    key: string,
    p: { contentType: string; contentLength: number; expiresS?: number },
  ): Promise<string>;
  presignGet(
    key: string,
    p?: { expiresS?: number; filename?: string; contentType?: string },
  ): Promise<string>;
  head(key: string): Promise<{ size: number; contentType: string | null } | null>;
  getBuffer(key: string, maxBytes: number): Promise<Buffer>;
  getStream(key: string): Promise<Readable>;
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  copy(from: string, to: string): Promise<void>;
  delete(key: string): Promise<void>;
  /** Deletes every object under a prefix (organisation deletion); returns how many were removed. */
  deletePrefix(prefix: string): Promise<number>;
}

export interface S3Config {
  endpoint: string;
  region?: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** endpoint the browser uses for presigned URLs, when it differs from the server's (e.g. Docker networking) */
  publicEndpoint?: string;
}

export class S3Storage implements Storage {
  private readonly s3: S3Client;
  private readonly signer: S3Client;
  constructor(private readonly cfg: S3Config) {
    const base = {
      region: cfg.region ?? 'auto',
      forcePathStyle: true,
      credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
      requestChecksumCalculation: 'WHEN_REQUIRED' as const,
      responseChecksumValidation: 'WHEN_REQUIRED' as const,
    };
    this.s3 = new S3Client({ ...base, endpoint: cfg.endpoint });
    this.signer = cfg.publicEndpoint ? new S3Client({ ...base, endpoint: cfg.publicEndpoint }) : this.s3;
  }

  /** Development only: creates the bucket if it does not exist (R2 buckets are created in the dashboard). */
  async ensureBucket(): Promise<void> {
    try {
      await this.s3.send(new HeadBucketCommand({ Bucket: this.cfg.bucket }));
    } catch {
      await this.s3.send(new CreateBucketCommand({ Bucket: this.cfg.bucket }));
    }
  }

  async presignPut(
    key: string,
    p: { contentType: string; contentLength: number; expiresS?: number },
  ): Promise<string> {
    // Content-Type and Content-Length are signed: an upload with another type or size is refused by storage.
    return getSignedUrl(
      this.signer,
      new PutObjectCommand({
        Bucket: this.cfg.bucket,
        Key: key,
        ContentType: p.contentType,
        ContentLength: p.contentLength,
      }),
      { expiresIn: p.expiresS ?? 900, signableHeaders: new Set(['content-type', 'content-length']) },
    );
  }

  async presignGet(
    key: string,
    p: { expiresS?: number; filename?: string; contentType?: string } = {},
  ): Promise<string> {
    return getSignedUrl(
      this.signer,
      new GetObjectCommand({
        Bucket: this.cfg.bucket,
        Key: key,
        ...(p.filename
          ? { ResponseContentDisposition: `attachment; filename="${p.filename.replace(/[^\w.-]+/g, '_')}"` }
          : {}),
        ...(p.contentType ? { ResponseContentType: p.contentType } : {}),
      }),
      { expiresIn: p.expiresS ?? 600 },
    );
  }

  async head(key: string): Promise<{ size: number; contentType: string | null } | null> {
    try {
      const r = await this.s3.send(new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
      return { size: Number(r.ContentLength ?? 0), contentType: r.ContentType ?? null };
    } catch (e) {
      if ((e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return null;
      throw e;
    }
  }

  async getStream(key: string): Promise<Readable> {
    const r = await this.s3.send(new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
    return r.Body as Readable;
  }

  async getBuffer(key: string, maxBytes: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of await this.getStream(key)) {
      n += (c as Buffer).length;
      if (n > maxBytes) throw new Error(`object ${key} larger than ${maxBytes} bytes`);
      chunks.push(c as Buffer);
    }
    return Buffer.concat(chunks);
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({ Bucket: this.cfg.bucket, Key: key, Body: body, ContentType: contentType }),
    );
  }

  async copy(from: string, to: string): Promise<void> {
    await this.s3.send(
      new CopyObjectCommand({
        Bucket: this.cfg.bucket,
        CopySource: `${this.cfg.bucket}/${encodeURIComponent(from).replace(/%2F/g, '/')}`,
        Key: to,
      }),
    );
  }

  async delete(key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
  }

  async deletePrefix(prefix: string): Promise<number> {
    if (!/^[a-z-]+\/[0-9a-f-]{36}\//.test(prefix)) throw new Error('deletePrefix needs <area>/<tenant id>/');
    let removed = 0;
    let token: string | undefined;
    do {
      const page = await this.s3.send(
        new ListObjectsV2Command({
          Bucket: this.cfg.bucket,
          Prefix: prefix,
          ContinuationToken: token,
          MaxKeys: 1000,
        }),
      );
      const keys = (page.Contents ?? []).flatMap((o) => (o.Key ? [{ Key: o.Key }] : []));
      if (keys.length) {
        await this.s3.send(
          new DeleteObjectsCommand({ Bucket: this.cfg.bucket, Delete: { Objects: keys, Quiet: true } }),
        );
        removed += keys.length;
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return removed;
  }
}

/** In-memory storage for unit tests (presigned URLs point at a fake host and are never fetched). */
export class MemoryStorage implements Storage {
  readonly objects = new Map<string, { body: Buffer; contentType: string }>();
  async presignPut(key: string, p: { contentType: string; contentLength: number }): Promise<string> {
    return `https://storage.test/${key}?put&type=${encodeURIComponent(p.contentType)}&len=${p.contentLength}`;
  }
  async presignGet(key: string): Promise<string> {
    return `https://storage.test/${key}?get`;
  }
  async head(key: string) {
    const o = this.objects.get(key);
    return o ? { size: o.body.length, contentType: o.contentType } : null;
  }
  async getBuffer(key: string, maxBytes: number): Promise<Buffer> {
    const o = this.objects.get(key);
    if (!o) throw new Error(`no object ${key}`);
    if (o.body.length > maxBytes) throw new Error(`object ${key} larger than ${maxBytes} bytes`);
    return o.body;
  }
  async getStream(key: string): Promise<Readable> {
    return Readable.from([await this.getBuffer(key, Number.MAX_SAFE_INTEGER)]);
  }
  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    this.objects.set(key, { body, contentType });
  }
  async copy(from: string, to: string): Promise<void> {
    const o = this.objects.get(from);
    if (!o) throw new Error(`no object ${from}`);
    this.objects.set(to, { body: o.body, contentType: o.contentType });
  }
  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
  async deletePrefix(prefix: string): Promise<number> {
    let n = 0;
    for (const k of [...this.objects.keys()]) if (k.startsWith(prefix)) n += this.objects.delete(k) ? 1 : 0;
    return n;
  }
}
