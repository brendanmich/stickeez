// Acts as a second device: signs in, unlocks the account key with the recovery key, pulls the
// whole log, decrypts every blob with @stickeez/crypto and rebuilds the docs with JS Automerge.
// Prints { noteId: text } for the live notes as JSON.
//   tsx verify-log.ts <server> <username> <password-env-var> <recovery-key-file>
import fs from 'node:fs';
import * as A from '@automerge/automerge';
import { decryptBlob, fromB64u, indexDocId, parseRecoveryKey, unwrapRecovery, type BlobKind } from '@stickeez/crypto';

const [server, username, passwordVar, rkFile] = process.argv.slice(2);
if (!server || !username || !passwordVar || !rkFile) throw new Error('usage: verify-log <server> <username> <password-env-var> <recovery-key-file>');

async function call<T>(path: string, init: RequestInit & { token?: string } = {}): Promise<T> {
  const res = await fetch(`${server}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      origin: server!, // a browser-like (web) device
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
    },
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

const session = await call<{ accessToken: string; user: { id: string } }>('/v1/auth/login', {
  method: 'POST',
  body: JSON.stringify({ username, password: process.env[passwordVar], device: { kind: 'web', name: 'e2e verifier' } }),
});
const token = session.accessToken;
const userId = session.user.id;

const env = await call<{ epoch: number; envelopes: { kind: string; envelope: string }[] }>('/v1/keys/envelopes', { token });
const recovery = env.envelopes.find((e) => e.kind === 'recovery')!;
const ak = await unwrapRecovery({ userId, epoch: env.epoch }, parseRecoveryKey(fs.readFileSync(rkFile, 'utf8').trim()), fromB64u(recovery.envelope));

type Blob = { seq: number; docId: string; kind: BlobKind; epoch: number; ciphertext: string };
const docs = new Map<string, A.Doc<any>>();
let after = 0;
for (;;) {
  const page = await call<{ blobs: Blob[]; more: boolean }>(`/v1/log?after=${after}`, { token });
  for (const b of page.blobs) {
    const plain = await decryptBlob({ ak, userId, docId: b.docId, epoch: b.epoch, kind: b.kind }, fromB64u(b.ciphertext));
    // loadIncremental takes both concatenated changes and saved docs (snapshots).
    docs.set(b.docId, A.loadIncremental(docs.get(b.docId) ?? A.init<any>(), plain));
    after = b.seq;
  }
  if (!page.more) break;
}

const index = docs.get(await indexDocId(ak, userId));
if (!index) throw new Error('no index doc in the log');
const out: Record<string, string> = {};
for (const [noteId, entry] of Object.entries<any>(index.notes)) {
  if (entry.deletedAt != null) continue;
  // Scalar strings come back as Automerge ImmutableString objects, not JS strings.
  const doc = docs.get(String(entry.docId));
  out[noteId] = typeof doc?.text === 'string' ? doc.text : `<no text: ${JSON.stringify(doc)}>`;
}
console.log(JSON.stringify({ blobs: after, notes: out }));
