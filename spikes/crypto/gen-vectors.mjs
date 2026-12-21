// Phase 0, spike 4: test vectors from WebCrypto (the same API the PWA uses on iOS Safari).
// Usage: node gen-vectors.mjs <out.json>      — write vectors
//        node gen-vectors.mjs --verify <in.json> — check vectors written by Swift/CryptoKit
import fs from 'node:fs';

const { subtle } = globalThis.crypto;
const te = new TextEncoder();
const hex = (b) => Buffer.from(b).toString('hex');
const unhex = (h) => new Uint8Array(Buffer.from(h, 'hex'));
// Deterministic "random" bytes so the vectors are reproducible.
const det = (label, n) => {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (label.charCodeAt(i % label.length) * 31 + i * 7) & 0xff;
  return out;
};

async function hkdf(ikm, salt, info, length) {
  const key = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}
async function gcmSeal(key, nonce, aad, plaintext) {
  const k = await subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  return new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 }, k, plaintext));
}
async function gcmOpen(key, nonce, aad, sealed) {
  const k = await subtle.importKey('raw', key, 'AES-GCM', false, ['decrypt']);
  return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 }, k, sealed));
}
async function hmac(key, data) {
  const k = await subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle.sign('HMAC', k, data));
}
async function ecdh(privPkcs8, peerRaw) {
  const priv = await subtle.importKey('pkcs8', privPkcs8, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const pub = await subtle.importKey('raw', peerRaw, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
  return new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256));
}

async function generate(out) {
  const ak = det('account-key', 32);
  const v = { source: 'webcrypto', node: process.version, hkdf: [], gcm: [], hmac: [], ecdh: [] };
  for (const [salt, info, len] of [['user-1', 'stickeez/v1/doc/AAAAAAAAAAAAAAAAAAAAAA', 32], ['', 'stickeez/v1/index-id', 16], ['user-2', '', 42]]) {
    v.hkdf.push({ ikm: hex(ak), salt: hex(te.encode(salt)), info: hex(te.encode(info)), length: len, okm: hex(await hkdf(ak, te.encode(salt), te.encode(info), len)) });
  }
  for (const [pt, aad] of [['', ''], ['hello stickies ✨', 'stickeez/v1|user|doc|1|changes'], ['x'.repeat(1000), '']]) {
    const key = det(`gcm-${pt.length}`, 32), nonce = det(`nonce-${pt.length}`, 12);
    v.gcm.push({ key: hex(key), nonce: hex(nonce), aad: hex(te.encode(aad)), plaintext: hex(te.encode(pt)), sealed: hex(await gcmSeal(key, nonce, te.encode(aad), te.encode(pt))) });
  }
  v.hmac.push({ key: hex(det('pairing', 32)), data: hex(te.encode('join')), mac: hex(await hmac(det('pairing', 32), te.encode('join'))) });
  for (let i = 0; i < 2; i++) {
    const a = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const b = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const aJwk = await subtle.exportKey('jwk', a.privateKey);
    v.ecdh.push({
      privateD: hex(Buffer.from(aJwk.d, 'base64url')),
      privatePkcs8: hex(await subtle.exportKey('pkcs8', a.privateKey)),
      peerPublicRaw: hex(await subtle.exportKey('raw', b.publicKey)),
      shared: hex(await ecdh(await subtle.exportKey('pkcs8', a.privateKey), await subtle.exportKey('raw', b.publicKey))),
    });
  }
  fs.writeFileSync(out, JSON.stringify(v, null, 2) + '\n');
  console.log(`wrote ${out}`);
}

async function verify(file) {
  const v = JSON.parse(fs.readFileSync(file, 'utf8'));
  let fails = 0;
  const ok = (name, cond) => { console.log(`${cond ? 'ok  ' : 'FAIL'} [webcrypto ← ${v.source}] ${name}`); if (!cond) fails++; };
  for (const [i, t] of v.hkdf.entries()) ok(`hkdf ${i}`, hex(await hkdf(unhex(t.ikm), unhex(t.salt), unhex(t.info), t.length)) === t.okm);
  for (const [i, t] of v.gcm.entries()) {
    ok(`gcm seal ${i}`, hex(await gcmSeal(unhex(t.key), unhex(t.nonce), unhex(t.aad), unhex(t.plaintext))) === t.sealed);
    ok(`gcm open ${i}`, hex(await gcmOpen(unhex(t.key), unhex(t.nonce), unhex(t.aad), unhex(t.sealed))) === t.plaintext);
    const tampered = unhex(t.aad + '00');
    ok(`gcm rejects other AAD ${i}`, await gcmOpen(unhex(t.key), unhex(t.nonce), tampered, unhex(t.sealed)).then(() => false, () => true));
  }
  for (const [i, t] of v.hmac.entries()) ok(`hmac ${i}`, hex(await hmac(unhex(t.key), unhex(t.data))) === t.mac);
  for (const [i, t] of v.ecdh.entries()) ok(`ecdh ${i}`, hex(await ecdh(unhex(t.privatePkcs8), unhex(t.peerPublicRaw))) === t.shared);
  process.exitCode = fails ? 1 : 0;
}

if (process.argv[2] === '--verify') await verify(process.argv[3]);
else await generate(process.argv[2]);
