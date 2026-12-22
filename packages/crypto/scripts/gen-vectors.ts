// Writes fixtures/crypto/v1.json: inputs and expected outputs for every construction in
// docs/security/crypto.md. Keys are random, so regenerate only when the spec changes; both the TS
// and Swift test suites must reproduce the committed file exactly.
import fs from 'node:fs';
import { subtle } from 'node:crypto';
import {
  b64u,
  blobAad,
  docKey,
  encryptBlob,
  envelopeAad,
  formatRecoveryKey,
  generateKeyPair,
  hex,
  indexDocId,
  pad,
  prfSalt,
  randomBytes,
  wrapForDevice,
  wrapForPasskey,
  wrapRecovery,
  type KeyPair,
} from '../src/index.js';
import { pairingVectors } from './pairing-vectors.js';

async function exportPair(kp: KeyPair) {
  const jwk = await subtle.exportKey('jwk', kp.privateKey as CryptoKey);
  return { d: hex(Uint8Array.from(Buffer.from(jwk.d!, 'base64url'))), publicKey: hex(kp.publicKey) };
}

const out = process.argv[2];
if (!out) throw new Error('usage: gen-vectors <out.json>');

const ak = randomBytes(32);
const rk = randomBytes(32);
const userId = b64u(randomBytes(16));
const docId = b64u(randomBytes(16));
const deviceId = b64u(randomBytes(16));
const credentialId = b64u(randomBytes(32));
const epoch = 3;

const blobs = [];
for (const [kind, len] of [['changes', 0], ['changes', 17], ['snapshot', 300], ['changes', 70_000]] as const) {
  const plaintext = randomBytes(len);
  const nonce = randomBytes(12);
  blobs.push({
    kind,
    plaintext: hex(plaintext),
    nonce: hex(nonce),
    aad: hex(blobAad(userId, docId, epoch, kind)),
    paddedLength: pad(plaintext).length,
    blob: hex(await encryptBlob({ ak, userId, docId, epoch, kind }, plaintext, nonce)),
  });
}

const recoveryNonce = randomBytes(12);
const device = await generateKeyPair(true);
const ephemeral = await generateKeyPair(true);
const deviceNonce = randomBytes(12);
const prfOutput = randomBytes(32);
const prfNonce = randomBytes(12);

const vectors = {
  spec: 'docs/security/crypto.md v1',
  inputs: { ak: hex(ak), rk: hex(rk), userId, docId, deviceId, credentialId, epoch },
  docKey: hex(await docKey(ak, userId, docId)),
  indexDocId: await indexDocId(ak, userId),
  recoveryKeyText: formatRecoveryKey(rk),
  blobs,
  recovery: {
    nonce: hex(recoveryNonce),
    aad: hex(envelopeAad(userId, 'recovery', '', epoch)),
    envelope: hex(await wrapRecovery({ userId, epoch }, rk, ak, recoveryNonce)),
  },
  device: {
    device: await exportPair(device),
    ephemeral: await exportPair(ephemeral),
    nonce: hex(deviceNonce),
    envelope: hex(await wrapForDevice({ userId, epoch, deviceId, devicePublicKey: device.publicKey }, ak, ephemeral, deviceNonce)),
  },
  passkeyPrf: {
    prfSalt: hex(await prfSalt()),
    prfOutput: hex(prfOutput),
    nonce: hex(prfNonce),
    envelope: hex(await wrapForPasskey({ userId, epoch, credentialId }, prfOutput, ak, prfNonce)),
  },
  pairing: await pairingVectors(ak, userId, epoch),
};
fs.writeFileSync(out, JSON.stringify(vectors, null, 2) + '\n');
console.log(`wrote ${out}`);
