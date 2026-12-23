import { connect } from 'node:net';
import type { Readable } from 'node:stream';

export interface ScanResult {
  clean: boolean;
  /** signature name when infected, error text when the scan failed */
  detail: string | null;
}

export interface Scanner {
  scan(stream: Readable | Buffer): Promise<ScanResult>;
}

/**
 * clamd INSTREAM client (ClamAV 1.4 LTS / 1.5). Streams the file in chunks of at most 64 KiB, each prefixed with
 * its 4-byte big-endian length, ends with a zero-length chunk and reads one reply:
 * "stream: OK", "stream: <signature> FOUND" or "... ERROR". Anything other than OK is treated as not clean.
 */
export class ClamdScanner implements Scanner {
  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly timeoutMs = 120_000,
  ) {}

  async ping(): Promise<boolean> {
    return new Promise((resolve) => {
      const s = connect(this.port, this.host, () => s.end('zPING\0'));
      let buf = '';
      s.setTimeout(5000, () => {
        s.destroy();
        resolve(false);
      });
      s.on('data', (d) => (buf += d.toString()));
      s.on('error', () => resolve(false));
      s.on('close', () => resolve(buf.replace(/\0/g, '').trim() === 'PONG'));
    });
  }

  scan(input: Readable | Buffer): Promise<ScanResult> {
    return new Promise((resolve, reject) => {
      const sock = connect(this.port, this.host);
      let reply = '';
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        fn();
      };
      sock.setTimeout(this.timeoutMs, () => {
        sock.destroy();
        finish(() => reject(new Error('clamd timed out')));
      });
      sock.on('error', (e) => finish(() => reject(e)));
      sock.on('data', (d) => (reply += d.toString('utf8')));
      sock.on('close', () =>
        finish(() => {
          const r = reply.replace(/\0/g, '').trim();
          if (/^stream: OK$/.test(r)) resolve({ clean: true, detail: null });
          else if (/FOUND$/.test(r))
            resolve({ clean: false, detail: r.replace(/^stream:\s*/, '').replace(/\s*FOUND$/, '') });
          else if (r) resolve({ clean: false, detail: `scan error: ${r.slice(0, 200)}` });
          else reject(new Error('clamd closed without a reply'));
        }),
      );
      sock.on('connect', async () => {
        try {
          sock.write('zINSTREAM\0');
          const send = (chunk: Buffer) => {
            for (let i = 0; i < chunk.length; i += 65_536) {
              const part = chunk.subarray(i, i + 65_536);
              const len = Buffer.alloc(4);
              len.writeUInt32BE(part.length);
              if (!sock.write(Buffer.concat([len, part])))
                return new Promise<void>((r) => sock.once('drain', () => r()));
            }
            return Promise.resolve();
          };
          if (Buffer.isBuffer(input)) await send(input);
          else for await (const c of input) await send(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
          sock.write(Buffer.alloc(4));
        } catch (e) {
          sock.destroy();
          finish(() => reject(e as Error));
        }
      });
    });
  }
}

/** Test double: flags the EICAR test string, everything else is clean. */
export class FakeScanner implements Scanner {
  async scan(input: Readable | Buffer): Promise<ScanResult> {
    const chunks: Buffer[] = [];
    if (Buffer.isBuffer(input)) chunks.push(input);
    else for await (const c of input) chunks.push(Buffer.from(c as Uint8Array));
    const s = Buffer.concat(chunks).toString('latin1');
    return s.includes('EICAR-STANDARD-ANTIVIRUS-TEST-FILE')
      ? { clean: false, detail: 'Eicar-Test-Signature' }
      : { clean: true, detail: null };
  }
}
