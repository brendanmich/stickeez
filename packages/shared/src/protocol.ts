// The encrypted sync protocol (IMPLEMENTATION_PLAN.md §7.3). The server treats `ciphertext` as
// opaque; it only checks shapes, sizes, epochs and quotas.
import { z } from 'zod';
import { ID_PATTERN, isCanonicalB64url } from './ids.js';

export const SYNC_PATH = '/v1/sync';
/** Clients must send `auth` within this many milliseconds of connecting. */
export const AUTH_DEADLINE_MS = 5_000;
export const MAX_PULL_LIMIT = 500;

export const Id = z.string().regex(ID_PATTERN);
export const B64url = z.string().refine(isCanonicalB64url, 'must be canonical unpadded base64url');
export const Seq = z.number().int().nonnegative();
export const Epoch = z.number().int().positive();
export const BlobKind = z.enum(['changes', 'snapshot']);
export type BlobKind = z.infer<typeof BlobKind>;

/** A blob as the server stores and relays it. */
export const Blob = z.object({
  seq: Seq,
  docId: Id,
  kind: BlobKind,
  epoch: Epoch,
  deviceId: Id,
  ciphertext: B64url,
});
export type Blob = z.infer<typeof Blob>;

// ---- client → server ----

export const AuthMsg = z.object({ type: z.literal('auth'), token: z.string().min(1).max(4096) });
export const PullMsg = z.object({
  type: z.literal('pull'),
  after: Seq,
  limit: z.number().int().min(1).max(MAX_PULL_LIMIT).optional(),
});
export const PushMsg = z.object({
  type: z.literal('push'),
  /** Client-chosen ID echoed in the `ack` or `error`, so the client can clear its outbox. */
  clientId: z.string().min(1).max(64),
  docId: Id,
  kind: BlobKind,
  epoch: Epoch,
  /** Snapshots only: the server deletes this doc's older blobs with `seq <= coversSeq`. */
  coversSeq: Seq.optional(),
  ciphertext: B64url.min(2), // at least one byte
});
export const PurgeMsg = z.object({ type: z.literal('purge'), docId: Id });

export const ClientMsg = z.discriminatedUnion('type', [AuthMsg, PullMsg, PushMsg, PurgeMsg]);
export type ClientMsg = z.infer<typeof ClientMsg>;
export type PushMsg = z.infer<typeof PushMsg>;

// ---- server → client ----

export type HelloMsg = { type: 'hello'; logId: string; headSeq: number; keyEpoch: number | null; deviceId: string };
/** A page of the log (`live: false`) or blobs pushed by another device just now (`live: true`). */
export type BlobsMsg = { type: 'blobs'; blobs: Blob[]; live: boolean };
export type CaughtUpMsg = { type: 'caughtUp'; seq: number };
export type AckMsg = { type: 'ack'; clientId: string; seq: number };
export type PurgedMsg = { type: 'purged'; docId: string; removed: number };
export type ErrorMsg = { type: 'error'; code: string; message: string; clientId?: string };
export type RevokedMsg = { type: 'revoked' };
export type KeyRotatedMsg = { type: 'keyRotated'; epoch: number };
export type QuotaMsg = { type: 'quota'; usedBytes: number; maxBytes: number; usedBlobs: number; maxBlobs: number };

export type ServerMsg =
  | HelloMsg
  | BlobsMsg
  | CaughtUpMsg
  | AckMsg
  | PurgedMsg
  | ErrorMsg
  | RevokedMsg
  | KeyRotatedMsg
  | QuotaMsg;
