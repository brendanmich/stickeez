// docs/security/crypto.md, v1, on WebCrypto. Section numbers refer to that spec.
// Optional `nonce` / `ephemeral` parameters exist only so test vectors can be reproduced.
import { b64u, base32, concat, fromBase32, lp, readU32, u32, utf8 } from './bytes.js';

const subtle = globalThis.crypto.subtle;
const VERSION = 0x01;

export type BlobKind = 'changes' | 'snapshot';
export type EnvelopeKind = 'recovery' | 'device' | 'passkey_prf';

export class DecryptError extends Error {}

/** CSPRNG bytes. getRandomValues fills at most 64 KiB per call, so larger requests are chunked. */
export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let at = 0; at < n; at += 65536) globalThis.crypto.getRandomValues(out.subarray(at, Math.min(n, at + 65536)));
  return out;
}

// WebCrypto takes BufferSource; a Uint8Array over a plain ArrayBuffer is fine at runtime, but newer
// TS lib types distinguish SharedArrayBuffer, so narrow here once.
const buf = (b: Uint8Array) => b as Uint8Array<ArrayBuffer>;

export async function hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const key = await subtle.importKey('raw', buf(ikm), 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: buf(salt), info: buf(info) }, key, length * 8));
}

export async function seal(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  const k = await subtle.importKey('raw', buf(key), 'AES-GCM', false, ['encrypt']);
  return new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: buf(nonce), additionalData: buf(aad), tagLength: 128 }, k, buf(plaintext)));
}

export async function open(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, sealed: Uint8Array): Promise<Uint8Array> {
  const k = await subtle.importKey('raw', buf(key), 'AES-GCM', false, ['decrypt']);
  try {
    return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: buf(nonce), additionalData: buf(aad), tagLength: 128 }, k, buf(sealed)));
  } catch {
    throw new DecryptError('authentication failed');
  }
}

export async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await subtle.importKey('raw', buf(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle.sign('HMAC', k, buf(data)));
}

export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle.digest('SHA-256', buf(data)));
}

// ---- P-256 ----

export type KeyPair = { privateKey: CryptoKey; publicKey: Uint8Array /* 65-byte X9.63 */ };

export async function generateKeyPair(extractable = false): Promise<KeyPair> {
  const kp = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, extractable, ['deriveBits']);
  return { privateKey: kp.privateKey, publicKey: new Uint8Array(await subtle.exportKey('raw', kp.publicKey)) };
}

/** Imports a private key from its scalar `d` and public point (tests and vectors). */
export async function importKeyPair(d: Uint8Array, publicKey: Uint8Array): Promise<KeyPair> {
  const jwk: JsonWebKey = {
    kty: 'EC',
    crv: 'P-256',
    d: b64u(d),
    x: b64u(publicKey.subarray(1, 33)),
    y: b64u(publicKey.subarray(33, 65)),
  };
  const privateKey = await subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  return { privateKey, publicKey };
}

export async function ecdh(privateKey: CryptoKey, peer: Uint8Array): Promise<Uint8Array> {
  if (peer.length !== 65 || peer[0] !== 0x04) throw new Error('expected a 65-byte uncompressed P-256 point');
  const pub = await subtle.importKey('raw', buf(peer), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  return new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: pub }, privateKey, 256));
}

// ---- §2 keys ----

export async function docKey(ak: Uint8Array, userId: string, docId: string): Promise<Uint8Array> {
  return hkdf(ak, utf8(userId), utf8(`stickeez/v1/doc-key/${docId}`), 32);
}

export async function indexDocId(ak: Uint8Array, userId: string): Promise<string> {
  return b64u(await hkdf(ak, utf8(userId), utf8('stickeez/v1/index-id'), 16));
}

/** 52 Crockford base32 characters in groups of 4. */
export function formatRecoveryKey(rk: Uint8Array): string {
  if (rk.length !== 32) throw new Error('recovery key must be 32 bytes');
  return base32(rk).match(/.{1,4}/g)!.join('-');
}

export function parseRecoveryKey(text: string): Uint8Array {
  return fromBase32(text, 32);
}

// ---- §3 blobs ----

export function paddedSize(plaintextLength: number): number {
  const size = plaintextLength + 4;
  if (size > 65536) return Math.ceil(size / 65536) * 65536;
  let p = 256;
  while (p < size) p *= 2;
  return p;
}

export function pad(p: Uint8Array): Uint8Array {
  const out = new Uint8Array(paddedSize(p.length));
  out.set(u32(p.length), 0);
  out.set(p, 4);
  return out;
}

export function unpad(pp: Uint8Array): Uint8Array {
  if (pp.length < 4) throw new DecryptError('padded plaintext too short');
  const len = readU32(pp, 0);
  if (len > pp.length - 4) throw new DecryptError('bad padding length');
  for (let i = 4 + len; i < pp.length; i++) if (pp[i] !== 0) throw new DecryptError('non-zero padding');
  return pp.slice(4, 4 + len);
}

export function blobAad(userId: string, docId: string, epoch: number, kind: BlobKind): Uint8Array {
  return concat(utf8('stickeez/v1/blob'), lp(userId), lp(docId), u32(epoch), lp(kind));
}

export type BlobContext = { ak: Uint8Array; userId: string; docId: string; epoch: number; kind: BlobKind };

export async function encryptBlob(ctx: BlobContext, plaintext: Uint8Array, nonce = randomBytes(12)): Promise<Uint8Array> {
  const key = await docKey(ctx.ak, ctx.userId, ctx.docId);
  const ct = await seal(key, nonce, blobAad(ctx.userId, ctx.docId, ctx.epoch, ctx.kind), pad(plaintext));
  return concat(Uint8Array.of(VERSION), u32(ctx.epoch), nonce, ct);
}

export async function decryptBlob(ctx: BlobContext, blob: Uint8Array): Promise<Uint8Array> {
  if (blob.length < 1 + 4 + 12 + 16 || blob[0] !== VERSION) throw new DecryptError('unknown blob version');
  if (readU32(blob, 1) !== ctx.epoch) throw new DecryptError('epoch mismatch');
  const key = await docKey(ctx.ak, ctx.userId, ctx.docId);
  return unpad(await open(key, blob.subarray(5, 17), blobAad(ctx.userId, ctx.docId, ctx.epoch, ctx.kind), blob.subarray(17)));
}

// ---- §4 key envelopes ----

export function envelopeAad(userId: string, kind: EnvelopeKind, owner: string, epoch: number): Uint8Array {
  return concat(utf8('stickeez/v1/envelope'), lp(userId), lp(kind), lp(owner), u32(epoch));
}

type EnvCtx = { userId: string; epoch: number };

async function recoveryKek(rk: Uint8Array, userId: string) {
  return hkdf(rk, utf8(userId), utf8('stickeez/v1/recovery-kek'), 32);
}

export async function wrapRecovery(ctx: EnvCtx, rk: Uint8Array, ak: Uint8Array, nonce = randomBytes(12)): Promise<Uint8Array> {
  const ct = await seal(await recoveryKek(rk, ctx.userId), nonce, envelopeAad(ctx.userId, 'recovery', '', ctx.epoch), ak);
  return concat(Uint8Array.of(VERSION), nonce, ct);
}

export async function unwrapRecovery(ctx: EnvCtx, rk: Uint8Array, envelope: Uint8Array): Promise<Uint8Array> {
  if (envelope[0] !== VERSION || envelope.length !== 1 + 12 + 32 + 16) throw new DecryptError('bad recovery envelope');
  return open(await recoveryKek(rk, ctx.userId), envelope.subarray(1, 13), envelopeAad(ctx.userId, 'recovery', '', ctx.epoch), envelope.subarray(13));
}

async function deviceKek(z: Uint8Array, userId: string, eph: Uint8Array, device: Uint8Array) {
  return hkdf(z, utf8(userId), concat(utf8('stickeez/v1/device-kek'), eph, device), 32);
}

export async function wrapForDevice(
  ctx: EnvCtx & { deviceId: string; devicePublicKey: Uint8Array },
  ak: Uint8Array,
  ephemeral?: KeyPair,
  nonce = randomBytes(12),
): Promise<Uint8Array> {
  const eph = ephemeral ?? (await generateKeyPair());
  const kek = await deviceKek(await ecdh(eph.privateKey, ctx.devicePublicKey), ctx.userId, eph.publicKey, ctx.devicePublicKey);
  const ct = await seal(kek, nonce, envelopeAad(ctx.userId, 'device', ctx.deviceId, ctx.epoch), ak);
  return concat(Uint8Array.of(VERSION), eph.publicKey, nonce, ct);
}

export async function unwrapForDevice(ctx: EnvCtx & { deviceId: string; device: KeyPair }, envelope: Uint8Array): Promise<Uint8Array> {
  if (envelope[0] !== VERSION || envelope.length !== 1 + 65 + 12 + 32 + 16) throw new DecryptError('bad device envelope');
  const eph = envelope.subarray(1, 66);
  const kek = await deviceKek(await ecdh(ctx.device.privateKey, eph), ctx.userId, eph, ctx.device.publicKey);
  return open(kek, envelope.subarray(66, 78), envelopeAad(ctx.userId, 'device', ctx.deviceId, ctx.epoch), envelope.subarray(78));
}

/** The WebAuthn `prf.eval.first` input. */
export async function prfSalt(): Promise<Uint8Array> {
  return sha256(utf8('stickeez/v1/prf-salt'));
}

async function prfKek(prfOutput: Uint8Array, userId: string) {
  return hkdf(prfOutput, utf8(userId), utf8('stickeez/v1/prf-kek'), 32);
}

export async function wrapForPasskey(
  ctx: EnvCtx & { credentialId: string },
  prfOutput: Uint8Array,
  ak: Uint8Array,
  nonce = randomBytes(12),
): Promise<Uint8Array> {
  const ct = await seal(await prfKek(prfOutput, ctx.userId), nonce, envelopeAad(ctx.userId, 'passkey_prf', ctx.credentialId, ctx.epoch), ak);
  return concat(Uint8Array.of(VERSION), nonce, ct);
}

export async function unwrapForPasskey(ctx: EnvCtx & { credentialId: string }, prfOutput: Uint8Array, envelope: Uint8Array): Promise<Uint8Array> {
  if (envelope[0] !== VERSION || envelope.length !== 1 + 12 + 32 + 16) throw new DecryptError('bad passkey envelope');
  return open(await prfKek(prfOutput, ctx.userId), envelope.subarray(1, 13), envelopeAad(ctx.userId, 'passkey_prf', ctx.credentialId, ctx.epoch), envelope.subarray(13));
}

