// docs/security/crypto.md, v1, on WebCrypto. Section numbers refer to that spec.
// Optional `nonce` / `ephemeral` parameters exist only so test vectors can be reproduced.
import { b64u, base32, concat, equal, fromB64u, fromBase32, lp, readU32, u32, utf8 } from './bytes.js';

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

/**
 * The account key as raw bytes (Mac, tests), or as a non-extractable WebCrypto HKDF key (the PWA
 * keeps it that way in IndexedDB, plan §8.3). Everything derived from it takes either.
 */
export type AccountKey = Uint8Array | CryptoKey;

/** Imports raw account-key bytes as a non-extractable HKDF key. */
export async function importAccountKey(ak: Uint8Array): Promise<CryptoKey> {
  return subtle.importKey('raw', buf(ak), 'HKDF', false, ['deriveBits']);
}

export async function hkdf(ikm: AccountKey, salt: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const key = ikm instanceof Uint8Array ? await subtle.importKey('raw', buf(ikm), 'HKDF', false, ['deriveBits']) : ikm;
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

export async function docKey(ak: AccountKey, userId: string, docId: string): Promise<Uint8Array> {
  return hkdf(ak, utf8(userId), utf8(`stickeez/v1/doc-key/${docId}`), 32);
}

export async function indexDocId(ak: AccountKey, userId: string): Promise<string> {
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

export type BlobContext = { ak: AccountKey; userId: string; docId: string; epoch: number; kind: BlobKind };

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

// ---- §5 pairing ----

/** The QR form of a pairing: the server's pairingId and a 32-byte secret. */
export const PAIRING_QR_PREFIX = 'stickeez-pair:1:';

export function formatPairingQr(pairingId: string, secret: Uint8Array): string {
  if (secret.length !== 32) throw new Error('QR pairing secret must be 32 bytes');
  return `${PAIRING_QR_PREFIX}${pairingId}:${b64u(secret)}`;
}

export function parsePairingQr(text: string): { pairingId: string; secret: Uint8Array } {
  if (!text.startsWith(PAIRING_QR_PREFIX)) throw new Error('not a Stickeez pairing code');
  const [pairingId, secret] = text.slice(PAIRING_QR_PREFIX.length).split(':');
  const s = fromB64u(secret ?? '');
  if (!pairingId || s.length !== 32) throw new Error('not a Stickeez pairing code');
  return { pairingId, secret: s };
}

/**
 * The typed code: 16 Crockford base32 characters (80 bits). The first 20 bits are the lookup ID
 * sent to the server; the other 60 are the secret, as 8 bytes with the top 4 bits zero.
 */
export function formatPairingCode(lookup: number, secret: Uint8Array): string {
  if (!Number.isInteger(lookup) || lookup < 0 || lookup >= 1 << 20) throw new Error('lookup must be 20 bits');
  if (secret.length !== 8 || secret[0]! >> 4 !== 0) throw new Error('code secret must be 60 bits');
  let v = BigInt(lookup);
  for (const b of secret) v = (v << 8n) | BigInt(b);
  // lookup (20 bits) then secret (64 bits, top 4 zero) = 84 bits; drop the 4 zero bits.
  const bits = ((v >> 64n) << 60n) | (v & ((1n << 60n) - 1n));
  const bytes = new Uint8Array(10);
  for (let i = 9, x = bits; i >= 0; i--, x >>= 8n) bytes[i] = Number(x & 0xffn);
  return base32(bytes).match(/.{4}/g)!.join('-');
}

export function parsePairingCode(text: string): { lookup: number; secret: Uint8Array } {
  const bytes = fromBase32(text, 10);
  let v = 0n;
  for (const b of bytes) v = (v << 8n) | BigInt(b);
  const secret = new Uint8Array(8);
  for (let i = 7, x = v & ((1n << 60n) - 1n); i >= 0; i--, x >>= 8n) secret[i] = Number(x & 0xffn);
  return { lookup: Number(v >> 60n), secret };
}

/** A fresh typed code: a random 20-bit lookup (the server may ask for another) and secret. */
export function randomPairingSecret(kind: 'qr' | 'code'): Uint8Array {
  if (kind === 'qr') return randomBytes(32);
  const s = randomBytes(8);
  s[0]! &= 0x0f;
  return s;
}

async function pairingMacKey(secret: Uint8Array) {
  return hkdf(secret, new Uint8Array(0), utf8('stickeez/v1/pairing-mac'), 32);
}

/** Phone → server → Mac: proves the phone knows the secret and binds its public key. */
export async function pairingJoinTag(secret: Uint8Array, pairingId: string, phonePub: Uint8Array): Promise<Uint8Array> {
  return hmac(await pairingMacKey(secret), concat(utf8('stickeez/v1/pairing-join'), lp(pairingId), phonePub));
}

export async function verifyPairingJoin(secret: Uint8Array, pairingId: string, phonePub: Uint8Array, tag: Uint8Array): Promise<boolean> {
  return equal(await pairingJoinTag(secret, pairingId, phonePub), tag);
}

const pairingAad = (pairingId: string) => concat(utf8('stickeez/v1/pairing'), lp(pairingId));

async function pairingKek(z: Uint8Array, secret: Uint8Array, eph: Uint8Array, phonePub: Uint8Array) {
  return hkdf(z, secret, concat(utf8('stickeez/v1/pairing-kek'), eph, phonePub), 32);
}

export type PairingApproval = { ephPub: Uint8Array; envelope: Uint8Array; tag: Uint8Array };

/** Mac side, after verifying the join tag: wraps the account key for the phone. */
export async function approvePairing(
  ctx: { secret: Uint8Array; pairingId: string; phonePub: Uint8Array; userId: string; epoch: number },
  ak: Uint8Array,
  ephemeral?: KeyPair,
  nonce = randomBytes(12),
): Promise<PairingApproval> {
  const eph = ephemeral ?? (await generateKeyPair());
  const kek = await pairingKek(await ecdh(eph.privateKey, ctx.phonePub), ctx.secret, eph.publicKey, ctx.phonePub);
  const payload = concat(u32(ctx.epoch), lp(ctx.userId), ak);
  const envelope = concat(Uint8Array.of(VERSION), nonce, await seal(kek, nonce, pairingAad(ctx.pairingId), payload));
  const tag = await hmac(await pairingMacKey(ctx.secret), concat(utf8('stickeez/v1/pairing-approve'), lp(ctx.pairingId), eph.publicKey, envelope));
  return { ephPub: eph.publicKey, envelope, tag };
}

/** Phone side: checks the Mac's tag before trusting its key, then opens the account key. */
export async function openPairing(
  ctx: { secret: Uint8Array; pairingId: string; phone: KeyPair },
  approval: PairingApproval,
): Promise<{ epoch: number; userId: string; ak: Uint8Array }> {
  const expected = await hmac(
    await pairingMacKey(ctx.secret),
    concat(utf8('stickeez/v1/pairing-approve'), lp(ctx.pairingId), approval.ephPub, approval.envelope),
  );
  if (!equal(expected, approval.tag)) throw new DecryptError('pairing approval not from your Mac');
  const { envelope } = approval;
  if (envelope[0] !== VERSION || envelope.length < 1 + 12 + 16) throw new DecryptError('bad pairing envelope');
  const kek = await pairingKek(await ecdh(ctx.phone.privateKey, approval.ephPub), ctx.secret, approval.ephPub, ctx.phone.publicKey);
  const payload = await open(kek, envelope.subarray(1, 13), pairingAad(ctx.pairingId), envelope.subarray(13));
  const epoch = readU32(payload, 0);
  const idLen = readU32(payload, 4);
  if (payload.length !== 8 + idLen + 32) throw new DecryptError('bad pairing payload');
  return { epoch, userId: new TextDecoder().decode(payload.subarray(8, 8 + idLen)), ak: payload.slice(8 + idLen) };
}
