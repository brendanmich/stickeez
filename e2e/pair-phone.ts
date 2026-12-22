// Acts as a phone pairing with the Mac (crypto spec §5): reads the code the Mac shows, joins,
// waits for the Mac's approval and opens the account key. Prints { userId, epoch, akMatches }.
//   tsx pair-phone.ts <server> <pairing.json from `dev pair`> <qr|code> [recovery-key-file]
// With a recovery key file, checks that the key from pairing is the account's key.
import fs from 'node:fs';
import {
  b64u,
  equal,
  fromB64u,
  generateKeyPair,
  openPairing,
  pairingJoinTag,
  parsePairingCode,
  parsePairingQr,
  parseRecoveryKey,
  unwrapRecovery,
} from '@stickeez/crypto';

const [server, file, mode, rkFile] = process.argv.slice(2);
if (!server || !file || (mode !== 'qr' && mode !== 'code')) throw new Error('usage: pair-phone <server> <pairing.json> <qr|code> [rk-file]');

async function call<T>(path: string, body?: unknown, token?: string): Promise<T> {
  const res = await fetch(`${server}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', origin: server!, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

// The Mac writes the file once the pairing is open.
for (let i = 0; i < 100 && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 100));
const shown = JSON.parse(fs.readFileSync(file, 'utf8')) as { qr: string; code: string };
let pairingId: string, secret: Uint8Array;
if (mode === 'qr') ({ pairingId, secret } = parsePairingQr(shown.qr));
else {
  const code = parsePairingCode(shown.code);
  secret = code.secret;
  pairingId = (await call<{ pairingId: string }>('/v1/pairing/resolve', { lookup: code.lookup })).pairingId;
}

const phone = await generateKeyPair();
const tag = await pairingJoinTag(secret, pairingId, phone.publicKey);
const { claimToken } = await call<{ claimToken: string }>(`/v1/pairing/${pairingId}/join`, { phonePub: b64u(phone.publicKey), tag: b64u(tag), name: 'e2e phone' });

type Claim = { state: 'waiting' | 'refused' } | { state: 'approved'; ephPub: string; envelope: string; tag: string; session: { accessToken: string } };
let claim: Claim = { state: 'waiting' };
for (let i = 0; i < 100 && claim.state === 'waiting'; i++) {
  await new Promise((r) => setTimeout(r, 200));
  claim = await call<Claim>('/v1/pairing/claim', { claimToken });
}
if (claim.state !== 'approved') throw new Error(`pairing ${claim.state}`);
const opened = await openPairing({ secret, pairingId, phone }, { ephPub: fromB64u(claim.ephPub), envelope: fromB64u(claim.envelope), tag: fromB64u(claim.tag) });

let akMatches: boolean | null = null;
if (rkFile) {
  const env = await call<{ epoch: number; envelopes: { kind: string; envelope: string }[] }>('/v1/keys/envelopes', undefined, claim.session.accessToken);
  const recovery = env.envelopes.find((e) => e.kind === 'recovery')!;
  const ak = await unwrapRecovery({ userId: opened.userId, epoch: env.epoch }, parseRecoveryKey(fs.readFileSync(rkFile, 'utf8').trim()), fromB64u(recovery.envelope));
  akMatches = equal(ak, opened.ak);
}
console.log(JSON.stringify({ userId: opened.userId, epoch: opened.epoch, akMatches }));
