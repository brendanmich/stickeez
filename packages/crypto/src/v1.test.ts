import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { b64u, base32, fromB64u, fromBase32, fromHex, hex } from './bytes.js';
import {
  approvePairing,
  decryptBlob,
  formatPairingCode,
  formatPairingQr,
  importAccountKey,
  openPairing,
  pairingJoinTag,
  parsePairingCode,
  parsePairingQr,
  randomPairingSecret,
  verifyPairingJoin,
  DecryptError,
  docKey,
  encryptBlob,
  formatRecoveryKey,
  generateKeyPair,
  importKeyPair,
  indexDocId,
  paddedSize,
  parseRecoveryKey,
  prfSalt,
  randomBytes,
  unwrapForDevice,
  unwrapForPasskey,
  unwrapRecovery,
  wrapForDevice,
  wrapForPasskey,
  wrapRecovery,
  type BlobKind,
} from './v1.js';

const V = JSON.parse(fs.readFileSync(new URL('../../../fixtures/crypto/v1.json', import.meta.url), 'utf8'));
const ak = fromHex(V.inputs.ak);
const rk = fromHex(V.inputs.rk);
const { userId, docId, deviceId, credentialId, epoch } = V.inputs;

describe('fixtures/crypto/v1.json (shared with Swift)', () => {
  it('derives the doc key and index doc ID', async () => {
    expect(hex(await docKey(ak, userId, docId))).toBe(V.docKey);
    expect(await indexDocId(ak, userId)).toBe(V.indexDocId);
  });

  it('reproduces and opens every blob', async () => {
    for (const b of V.blobs) {
      const ctx = { ak, userId, docId, epoch, kind: b.kind as BlobKind };
      expect(hex(await encryptBlob(ctx, fromHex(b.plaintext), fromHex(b.nonce)))).toBe(b.blob);
      expect(hex(await decryptBlob(ctx, fromHex(b.blob)))).toBe(b.plaintext);
    }
  });

  it('reproduces and opens the key envelopes', async () => {
    const ctx = { userId, epoch };
    expect(hex(await wrapRecovery(ctx, rk, ak, fromHex(V.recovery.nonce)))).toBe(V.recovery.envelope);
    expect(hex(await unwrapRecovery(ctx, rk, fromHex(V.recovery.envelope)))).toBe(V.inputs.ak);

    const device = await importKeyPair(fromHex(V.device.device.d), fromHex(V.device.device.publicKey));
    const eph = await importKeyPair(fromHex(V.device.ephemeral.d), fromHex(V.device.ephemeral.publicKey));
    const dctx = { ...ctx, deviceId, devicePublicKey: device.publicKey };
    expect(hex(await wrapForDevice(dctx, ak, eph, fromHex(V.device.nonce)))).toBe(V.device.envelope);
    expect(hex(await unwrapForDevice({ ...ctx, deviceId, device }, fromHex(V.device.envelope)))).toBe(V.inputs.ak);

    expect(hex(await prfSalt())).toBe(V.passkeyPrf.prfSalt);
    const pctx = { ...ctx, credentialId };
    const prf = fromHex(V.passkeyPrf.prfOutput);
    expect(hex(await wrapForPasskey(pctx, prf, ak, fromHex(V.passkeyPrf.nonce)))).toBe(V.passkeyPrf.envelope);
    expect(hex(await unwrapForPasskey(pctx, prf, fromHex(V.passkeyPrf.envelope)))).toBe(V.inputs.ak);
  });

  it('formats and parses the recovery key', () => {
    expect(formatRecoveryKey(rk)).toBe(V.recoveryKeyText);
    expect(hex(parseRecoveryKey(V.recoveryKeyText))).toBe(V.inputs.rk);
  });
});

describe('pairing (§5)', () => {
  it('reproduces the shared pairing vectors, and the phone opens them', async () => {
    for (const p of V.pairing) {
      const secret = fromHex(p.secret);
      const phone = await importKeyPair(fromHex(p.phone.d), fromHex(p.phone.publicKey));
      const eph = await importKeyPair(fromHex(p.ephemeral.d), fromHex(p.ephemeral.publicKey));
      if (p.kind === 'qr') expect(parsePairingQr(p.text)).toEqual({ pairingId: p.pairingId, secret });
      else expect(parsePairingCode(p.text)).toEqual({ lookup: p.lookup, secret });
      expect(p.kind === 'qr' ? formatPairingQr(p.pairingId, secret) : formatPairingCode(p.lookup, secret)).toBe(p.text);
      expect(hex(await pairingJoinTag(secret, p.pairingId, phone.publicKey))).toBe(p.joinTag);
      const approval = await approvePairing({ secret, pairingId: p.pairingId, phonePub: phone.publicKey, userId, epoch }, ak, eph, fromHex(p.nonce));
      expect(hex(approval.envelope)).toBe(p.envelope);
      expect(hex(approval.tag)).toBe(p.approveTag);
      expect(await openPairing({ secret, pairingId: p.pairingId, phone }, approval)).toEqual({ epoch, userId, ak });
    }
  });

  it('rejects a join or an approval made without the secret', async () => {
    const secret = randomPairingSecret('code');
    const phone = await generateKeyPair();
    const attacker = await generateKeyPair();
    const tag = await pairingJoinTag(secret, 'PAIRING', phone.publicKey);
    expect(await verifyPairingJoin(secret, 'PAIRING', phone.publicKey, tag)).toBe(true);
    expect(await verifyPairingJoin(secret, 'PAIRING', attacker.publicKey, tag)).toBe(false); // key swapped
    expect(await verifyPairingJoin(secret, 'OTHER', phone.publicKey, tag)).toBe(false);
    expect(await verifyPairingJoin(randomPairingSecret('code'), 'PAIRING', phone.publicKey, tag)).toBe(false);

    const approval = await approvePairing({ secret, pairingId: 'PAIRING', phonePub: phone.publicKey, userId, epoch }, ak);
    // A server that swaps in its own ephemeral key can't produce the tag.
    const forged = await approvePairing({ secret: randomPairingSecret('code'), pairingId: 'PAIRING', phonePub: phone.publicKey, userId, epoch }, ak);
    await expect(openPairing({ secret, pairingId: 'PAIRING', phone }, { ...approval, ephPub: forged.ephPub })).rejects.toThrow(DecryptError);
    await expect(openPairing({ secret, pairingId: 'PAIRING', phone }, forged)).rejects.toThrow(DecryptError);
    await expect(openPairing({ secret, pairingId: 'OTHER', phone }, approval)).rejects.toThrow(DecryptError);
  });

  it('reads typed codes the way people type them, and keeps the secret to 60 bits', () => {
    const secret = randomPairingSecret('code');
    expect(secret[0]! >> 4).toBe(0);
    const code = formatPairingCode(0xabcde, secret);
    expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(parsePairingCode(code.toLowerCase().replace(/-/g, ' '))).toEqual({ lookup: 0xabcde, secret });
    expect(() => formatPairingCode(1 << 20, secret)).toThrow();
    expect(() => parsePairingQr('https://example.com')).toThrow();
  });

  it('derives the same keys from a non-extractable account key', async () => {
    const key = await importAccountKey(ak);
    expect(await indexDocId(key, userId)).toBe(V.indexDocId);
    expect(hex(await docKey(key, userId, docId))).toBe(V.docKey);
    const b = V.blobs[1];
    expect(hex(await decryptBlob({ ak: key, userId, docId, epoch, kind: b.kind }, fromHex(b.blob)))).toBe(b.plaintext);
  });
});

describe('blobs', () => {
  const ctx = { ak: randomBytes(32), userId: 'u'.repeat(22), docId: 'd'.repeat(22), epoch: 1, kind: 'changes' as const };

  it('pads to power-of-two buckets, then 64 KiB steps', () => {
    expect([0, 252, 253, 1000, 65532, 65533, 200_000].map(paddedSize)).toEqual([256, 256, 512, 1024, 65536, 131072, 262144]);
  });

  it('refuses to open a blob under any other context', async () => {
    const blob = await encryptBlob(ctx, new TextEncoder().encode('note text'));
    const wrong = [
      { ...ctx, docId: 'e'.repeat(22) },
      { ...ctx, userId: 'v'.repeat(22) },
      { ...ctx, kind: 'snapshot' as const },
      { ...ctx, epoch: 2 },
      { ...ctx, ak: randomBytes(32) },
    ];
    for (const w of wrong) await expect(decryptBlob(w, blob)).rejects.toBeInstanceOf(DecryptError);
    const flipped = blob.slice();
    flipped[30]! ^= 1;
    await expect(decryptBlob(ctx, flipped)).rejects.toBeInstanceOf(DecryptError);
    const otherVersion = blob.slice();
    otherVersion[0] = 2;
    await expect(decryptBlob(ctx, otherVersion)).rejects.toBeInstanceOf(DecryptError);
  });

  it('round-trips with fresh nonces (two encryptions differ)', async () => {
    const p = randomBytes(1234);
    const a = await encryptBlob(ctx, p);
    const b = await encryptBlob(ctx, p);
    expect(hex(a)).not.toBe(hex(b));
    expect(hex(await decryptBlob(ctx, a))).toBe(hex(p));
  });
});

describe('envelopes', () => {
  it('binds device envelopes to the device and its key', async () => {
    const ak = randomBytes(32);
    const phone = await generateKeyPair();
    const other = await generateKeyPair();
    const env = await wrapForDevice({ userId: 'u', epoch: 1, deviceId: 'phone', devicePublicKey: phone.publicKey }, ak);
    expect(hex(await unwrapForDevice({ userId: 'u', epoch: 1, deviceId: 'phone', device: phone }, env))).toBe(hex(ak));
    await expect(unwrapForDevice({ userId: 'u', epoch: 1, deviceId: 'other', device: phone }, env)).rejects.toThrow();
    await expect(unwrapForDevice({ userId: 'u', epoch: 1, deviceId: 'phone', device: other }, env)).rejects.toThrow();
    await expect(unwrapForDevice({ userId: 'u', epoch: 2, deviceId: 'phone', device: phone }, env)).rejects.toThrow();
  });

  it('refuses a recovery envelope with the wrong key', async () => {
    const env = await wrapRecovery({ userId: 'u', epoch: 1 }, rk, ak);
    await expect(unwrapRecovery({ userId: 'u', epoch: 1 }, randomBytes(32), env)).rejects.toBeInstanceOf(DecryptError);
  });
});

describe('encodings', () => {
  it('reads recovery keys the way people type them', () => {
    const typed = V.recoveryKeyText.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o').replace(/1/g, 'l');
    expect(hex(parseRecoveryKey(typed))).toBe(V.inputs.rk);
    expect(() => parseRecoveryKey(V.recoveryKeyText.slice(0, -1))).toThrow();
    expect(() => parseRecoveryKey(`${V.recoveryKeyText.slice(0, -1)}Z`)).toThrow(); // padding bits set
  });

  it('base64url and base32 round-trip every length', () => {
    for (let n = 0; n < 40; n++) {
      const bytes = randomBytes(n);
      expect(hex(fromB64u(b64u(bytes)))).toBe(hex(bytes));
      expect(b64u(bytes)).toBe(Buffer.from(bytes).toString('base64url'));
      expect(hex(fromBase32(base32(bytes), n))).toBe(hex(bytes));
    }
    expect(() => fromB64u('QR')).toThrow('non-canonical');
    expect(() => fromB64u('a')).toThrow();
  });
});
