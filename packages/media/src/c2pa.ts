import { Builder, LocalSigner, Reader } from '@contentauth/c2pa-node';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/** IPTC digital source types used in the c2pa.actions assertion. */
export const SOURCE = {
  ai: 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia',
  composite: 'http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia',
  digital: 'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCreation',
} as const;

export const SIGNABLE = ['image/jpeg', 'image/png', 'image/webp', 'video/mp4'] as const;

export interface CredentialInput {
  title: string;
  source: keyof typeof SOURCE;
  /** human-readable note, e.g. the generator used */
  softwareAgent: string;
}

/**
 * Content credentials (C2PA) for AI-generated and AI-composited media (Video Studio and Creative Studio rule).
 * Production: DigiSol's signing certificate chain and key from the environment (C2PA_CERT_PEM, C2PA_KEY_PEM, PKCS#8),
 * ideally a KMS-held key later. Development and tests: a throw-away certificate made with openssl.
 */
export class ContentCredentials {
  private constructor(private readonly signer: LocalSigner) {}

  static fromPem(certChainPem: string, keyPkcs8Pem: string): ContentCredentials {
    return new ContentCredentials(
      LocalSigner.newSigner(Buffer.from(certChainPem), Buffer.from(keyPkcs8Pem), 'es256'),
    );
  }

  /** Development only: an ephemeral ES256 chain (root + signer with the emailProtection EKU). */
  static async development(): Promise<ContentCredentials> {
    const dir = await mkdtemp(join(tmpdir(), 'md-c2pa-'));
    try {
      const o = (args: string[]) => exec('openssl', args, { cwd: dir });
      await o(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'ca.key']);
      await o([
        'req',
        '-x509',
        '-new',
        '-key',
        'ca.key',
        '-sha256',
        '-days',
        '30',
        '-subj',
        '/CN=MediaDispatch Dev C2PA Root/O=DigiSol Group (development)',
        '-addext',
        'basicConstraints=critical,CA:TRUE',
        '-addext',
        'keyUsage=critical,keyCertSign,cRLSign',
        '-out',
        'ca.pem',
      ]);
      await o(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'leaf.key']);
      await o(['pkcs8', '-topk8', '-nocrypt', '-in', 'leaf.key', '-out', 'leaf.pk8']);
      await o([
        'req',
        '-new',
        '-key',
        'leaf.key',
        '-subj',
        '/CN=MediaDispatch Dev Signer/O=DigiSol Group (development)',
        '-out',
        'leaf.csr',
      ]);
      await writeFile(
        join(dir, 'ext.cnf'),
        'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=emailProtection\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n',
      );
      await o([
        'x509',
        '-req',
        '-in',
        'leaf.csr',
        '-CA',
        'ca.pem',
        '-CAkey',
        'ca.key',
        '-CAcreateserial',
        '-days',
        '30',
        '-sha256',
        '-extfile',
        'ext.cnf',
        '-out',
        'leaf.pem',
      ]);
      const chain = `${await readFile(join(dir, 'leaf.pem'), 'utf8')}${await readFile(join(dir, 'ca.pem'), 'utf8')}`;
      return ContentCredentials.fromPem(chain, await readFile(join(dir, 'leaf.pk8'), 'utf8'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private async builder(c: CredentialInput): Promise<Builder> {
    return Builder.withJsonAsync({
      claim_generator_info: [{ name: 'DigiSol MediaDispatch', version: '0.3.3' }],
      title: c.title,
      assertions: [
        {
          label: 'c2pa.actions',
          data: {
            actions: [
              { action: 'c2pa.created', digitalSourceType: SOURCE[c.source], softwareAgent: c.softwareAgent },
            ],
          },
        },
      ],
    } as never);
  }

  /** Signs an in-memory image or video and returns the signed bytes. */
  async signBuffer(buf: Buffer, mime: (typeof SIGNABLE)[number], c: CredentialInput): Promise<Buffer> {
    const b = await this.builder(c);
    const out: { buffer: Buffer | null } = { buffer: null };
    b.sign(this.signer, { buffer: buf, mimeType: mime }, out as never);
    if (!out.buffer) throw new Error('C2PA signing produced no output');
    return out.buffer;
  }

  /** Signs a file on disk (large videos) into `outPath`. */
  async signFile(inPath: string, outPath: string, c: CredentialInput): Promise<void> {
    const b = await this.builder(c);
    b.sign(this.signer, { path: inPath } as never, { path: outPath } as never);
  }
}

/** Reads the digital source type from a signed asset (null when there is no manifest). */
export async function readSourceType(buf: Buffer, mime: string): Promise<string | null> {
  try {
    const r = await Reader.fromAsset({ buffer: buf, mimeType: mime });
    const a = r?.getActive() as
      { assertions?: { label: string; data?: { actions?: { digitalSourceType?: string }[] } }[] } | undefined;
    const act = a?.assertions?.find((x) => x.label.startsWith('c2pa.actions'));
    return act?.data?.actions?.[0]?.digitalSourceType ?? null;
  } catch {
    return null;
  }
}
