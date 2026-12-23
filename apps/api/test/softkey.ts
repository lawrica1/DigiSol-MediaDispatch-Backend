/**
 * Software WebAuthn authenticator (ES256, "none" attestation) for tests. Produces the same JSON a browser's
 * navigator.credentials.create()/get() returns, so the server runs its real verification code.
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

function cborHead(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(n, 1);
  return b;
}
type C = number | string | Buffer | Map<C, C> | Record<string, C>;
export function cbor(v: C): Buffer {
  if (typeof v === 'number') return v >= 0 ? cborHead(0, v) : cborHead(1, -1 - v);
  if (typeof v === 'string') {
    const b = Buffer.from(v, 'utf8');
    return Buffer.concat([cborHead(3, b.length), b]);
  }
  if (Buffer.isBuffer(v)) return Buffer.concat([cborHead(2, v.length), v]);
  const entries = v instanceof Map ? [...v.entries()] : Object.entries(v);
  return Buffer.concat([cborHead(5, entries.length), ...entries.flatMap(([k, val]) => [cbor(k), cbor(val)])]);
}

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest();

export class SoftKey {
  readonly credentialId = randomBytes(32);
  readonly #priv: KeyObject;
  readonly #pub: KeyObject;
  counter = 0;
  constructor(
    private readonly rpId: string,
    private readonly origin: string,
  ) {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.#priv = privateKey;
    this.#pub = publicKey;
  }
  get id(): string {
    return this.credentialId.toString('base64url');
  }
  #coseKey(): Buffer {
    const jwk = this.#pub.export({ format: 'jwk' }) as { x: string; y: string };
    return cbor(
      new Map<C, C>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x, 'base64url')],
        [-3, Buffer.from(jwk.y, 'base64url')],
      ]),
    );
  }
  #authData(flags: number, attested?: Buffer): Buffer {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(this.counter);
    return Buffer.concat([sha(this.rpId), Buffer.from([flags]), c, attested ?? Buffer.alloc(0)]);
  }
  /** Answers PublicKeyCredentialCreationOptionsJSON. */
  create(opts: { challenge: string }, origin = this.origin) {
    const clientData = Buffer.from(
      JSON.stringify({ type: 'webauthn.create', challenge: opts.challenge, origin, crossOrigin: false }),
    );
    const idLen = Buffer.alloc(2);
    idLen.writeUInt16BE(this.credentialId.length);
    const attested = Buffer.concat([Buffer.alloc(16), idLen, this.credentialId, this.#coseKey()]);
    const authData = this.#authData(0x01 | 0x04 | 0x40, attested);
    const attObj = cbor({ fmt: 'none', attStmt: {}, authData });
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientData.toString('base64url'),
        attestationObject: attObj.toString('base64url'),
        transports: ['usb'],
      },
    };
  }
  /** Answers PublicKeyCredentialRequestOptionsJSON. */
  get(opts: { challenge: string }, origin = this.origin) {
    this.counter += 1;
    const clientData = Buffer.from(
      JSON.stringify({ type: 'webauthn.get', challenge: opts.challenge, origin, crossOrigin: false }),
    );
    const authData = this.#authData(0x01 | 0x04);
    const signature = sign('sha256', Buffer.concat([authData, sha(clientData)]), this.#priv);
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientData.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: signature.toString('base64url'),
      },
    };
  }
}
