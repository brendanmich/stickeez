// The §5 pairing section of fixtures/crypto/v1.json (used by gen-vectors.ts).
import { subtle } from 'node:crypto';
import {
  approvePairing,
  b64u,
  formatPairingCode,
  formatPairingQr,
  generateKeyPair,
  hex,
  pairingJoinTag,
  randomBytes,
  randomPairingSecret,
  type KeyPair,
} from '../src/index.js';

async function exportPair(kp: KeyPair) {
  const jwk = await subtle.exportKey('jwk', kp.privateKey as CryptoKey);
  return { d: hex(Uint8Array.from(Buffer.from(jwk.d!, 'base64url'))), publicKey: hex(kp.publicKey) };
}

export async function pairingVectors(ak: Uint8Array, userId: string, epoch: number) {
  const out = [];
  for (const kind of ['qr', 'code'] as const) {
    const pairingId = b64u(randomBytes(16));
    const secret = randomPairingSecret(kind);
    const lookup = kind === 'code' ? (randomBytes(3).reduce((a, b) => (a << 8) | b, 0) & 0xfffff) : undefined;
    const phone = await generateKeyPair(true);
    const ephemeral = await generateKeyPair(true);
    const nonce = randomBytes(12);
    const approval = await approvePairing({ secret, pairingId, phonePub: phone.publicKey, userId, epoch }, ak, ephemeral, nonce);
    out.push({
      kind,
      pairingId,
      secret: hex(secret),
      text: kind === 'qr' ? formatPairingQr(pairingId, secret) : formatPairingCode(lookup!, secret),
      ...(lookup !== undefined ? { lookup } : {}),
      phone: await exportPair(phone),
      joinTag: hex(await pairingJoinTag(secret, pairingId, phone.publicKey)),
      ephemeral: await exportPair(ephemeral),
      nonce: hex(nonce),
      envelope: hex(approval.envelope),
      approveTag: hex(approval.tag),
    });
  }
  return out;
}
