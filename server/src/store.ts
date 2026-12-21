// The data-access layer. Anything that belongs to a user goes through `UserScope`, whose every
// query is filtered by that user's ID, so cross-user isolation is enforced here and nowhere else.
import type { Statement } from 'better-sqlite3';
import { ErrorCode } from '@stickeez/shared';
import type { Blob, BlobKind, DeviceInfo, DeviceKind, Envelope, Quota, QuotaPatch, Role } from '@stickeez/shared';
import type { Config } from './config.js';
import type { DB } from './db/db.js';
import { ApiError, randomId } from './util.js';

export type UserRow = {
  id: string;
  username: string;
  password_hash: string | null;
  role: Role;
  disabled_at: number | null;
  created_at: number;
  last_seen_at: number | null;
  key_epoch: number | null;
  log_id: string;
  head_seq: number;
  used_bytes: number;
  used_blobs: number;
};

export type DeviceState = 'pending' | 'active' | 'revoked';
export type DeviceRow = {
  id: string;
  user_id: string;
  kind: DeviceKind;
  name: string;
  state: DeviceState;
  agreement_pub: string | null;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
};

export type RefreshRow = {
  id: string;
  device_id: string;
  family_id: string;
  token_hash: string;
  created_at: number;
  expires_at: number;
  used_at: number | null;
  revoked_at: number | null;
  parent_id: string | null;
  /** Set when a retried refresh replaced this token before the client used it. */
  replaced_at: number | null;
};

export type InviteRow = {
  id: string;
  code_hash: string;
  created_by: string | null;
  role: Role;
  created_at: number;
  expires_at: number;
  used_by: string | null;
  used_at: number | null;
  revoked_at: number | null;
};

export type PasskeyRow = {
  id: string;
  user_id: string;
  credential_id: string;
  public_key: Buffer;
  sign_count: number;
  transports: string | null;
  backed_up: number;
  device_id: string | null;
  created_at: number;
  last_used_at: number | null;
};

type QuotaRow = {
  scope: string;
  max_bytes: number | null;
  max_blobs: number | null;
  max_blob_bytes: number | null;
  max_devices: number | null;
  push_per_minute: number | null;
};

export type AuditEvent = {
  event: string;
  userId?: string | null;
  deviceId?: string | null;
  detail?: Record<string, unknown>;
  ip?: string;
  userAgent?: string;
};

/** Ciphertext bytes per log page (before base64url). Keeps pages well under message and string limits. */
export const PAGE_BYTES = 4 * 1024 * 1024;

const QUOTA_COLUMNS: Record<keyof Quota, keyof QuotaRow> = {
  maxBytes: 'max_bytes',
  maxBlobs: 'max_blobs',
  maxBlobBytes: 'max_blob_bytes',
  maxDevices: 'max_devices',
  pushPerMinute: 'push_per_minute',
};

export class Store {
  private readonly cache = new Map<string, Statement>();

  constructor(
    readonly db: DB,
    readonly config: Config,
  ) {}

  stmt(sql: string): Statement {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  tx<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  forUser(userId: string): UserScope {
    return new UserScope(this, userId);
  }

  // ---- users ----

  createUser(input: { username: string; passwordHash: string | null; role: Role }, now = Date.now()): UserRow {
    if (this.userByUsername(input.username)) throw new ApiError(409, ErrorCode.UsernameTaken, 'That username is taken');
    const id = randomId();
    this.stmt(
      'INSERT INTO users (id, username, password_hash, role, created_at, log_id) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, input.username, input.passwordHash, input.role, now, randomId());
    return this.userById(id)!;
  }

  userById(id: string): UserRow | undefined {
    return this.stmt('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
  }

  userByUsername(username: string): UserRow | undefined {
    return this.stmt('SELECT * FROM users WHERE username = ?').get(username) as UserRow | undefined;
  }

  listUsers(): (UserRow & { active_devices: number })[] {
    return this.stmt(
      `SELECT u.*, (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id AND d.state = 'active') AS active_devices
       FROM users u ORDER BY u.created_at`,
    ).all() as (UserRow & { active_devices: number })[];
  }

  setDisabled(userId: string, disabled: boolean, now = Date.now()): void {
    this.stmt('UPDATE users SET disabled_at = ? WHERE id = ?').run(disabled ? now : null, userId);
  }

  setPasswordHash(userId: string, hash: string): void {
    this.stmt('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, userId);
  }

  deleteUser(userId: string): void {
    this.tx(() => {
      this.stmt('DELETE FROM users WHERE id = ?').run(userId);
      this.stmt('DELETE FROM quotas WHERE scope = ?').run(userId);
    });
  }

  activeAdminCount(): number {
    return (this.stmt("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled_at IS NULL").get() as { n: number }).n;
  }

  touchUser(userId: string, now = Date.now()): void {
    this.stmt('UPDATE users SET last_seen_at = ? WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)').run(
      now,
      userId,
      now - 60_000,
    );
  }

  // ---- invites ----

  createInvite(input: { codeHash: string; role: Role; createdBy: string | null; expiresAt: number }, now = Date.now()): string {
    const id = randomId();
    this.stmt(
      'INSERT INTO invites (id, code_hash, created_by, role, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, input.codeHash, input.createdBy, input.role, now, input.expiresAt);
    return id;
  }

  usableInvite(codeHash: string, now = Date.now()): InviteRow | undefined {
    return this.stmt(
      'SELECT * FROM invites WHERE code_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?',
    ).get(codeHash, now) as InviteRow | undefined;
  }

  /** Returns false if someone else used the invite first. */
  markInviteUsed(id: string, userId: string, now = Date.now()): boolean {
    return this.stmt('UPDATE invites SET used_by = ?, used_at = ? WHERE id = ? AND used_at IS NULL').run(userId, now, id).changes === 1;
  }

  listInvites(): InviteRow[] {
    return this.stmt('SELECT * FROM invites ORDER BY created_at DESC').all() as InviteRow[];
  }

  revokeInvite(id: string, now = Date.now()): boolean {
    return this.stmt('UPDATE invites SET revoked_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL').run(now, id).changes === 1;
  }

  // ---- one-time password links ----

  createPasswordToken(input: { tokenHash: string; purpose: 'setup' | 'reset'; userId: string | null; expiresAt: number }, now = Date.now()): void {
    if (input.purpose === 'setup') this.stmt("DELETE FROM password_tokens WHERE purpose = 'setup'").run();
    else this.stmt("DELETE FROM password_tokens WHERE purpose = 'reset' AND user_id = ?").run(input.userId);
    this.stmt(
      'INSERT INTO password_tokens (token_hash, purpose, user_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    ).run(input.tokenHash, input.purpose, input.userId, now, input.expiresAt);
  }

  /** Marks the link used and returns it, or undefined if it's unknown, used or expired. */
  consumePasswordToken(tokenHash: string, purpose: 'setup' | 'reset', now = Date.now()): { user_id: string | null } | undefined {
    return this.stmt(
      `UPDATE password_tokens SET used_at = ?
       WHERE token_hash = ? AND purpose = ? AND used_at IS NULL AND expires_at > ?
       RETURNING user_id`,
    ).get(now, tokenHash, purpose, now) as { user_id: string | null } | undefined;
  }

  // ---- devices and refresh tokens (looked up by ID while authenticating) ----

  deviceById(id: string): DeviceRow | undefined {
    return this.stmt('SELECT * FROM devices WHERE id = ?').get(id) as DeviceRow | undefined;
  }

  createDevice(userId: string, info: DeviceInfo, state: DeviceState = 'active', now = Date.now()): DeviceRow {
    const quota = this.effectiveQuota(userId);
    if (state !== 'revoked' && this.forUser(userId).activeDeviceCount() >= quota.maxDevices) {
      throw new ApiError(403, ErrorCode.DeviceLimit, `This account already has ${quota.maxDevices} devices. Revoke one first.`);
    }
    const id = randomId();
    this.stmt(
      'INSERT INTO devices (id, user_id, kind, name, state, agreement_pub, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, userId, info.kind, info.name, state, info.agreementPub ?? null, now, now);
    return this.deviceById(id)!;
  }

  touchDevice(id: string, now = Date.now()): void {
    this.stmt('UPDATE devices SET last_seen_at = ? WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)').run(now, id, now - 60_000);
  }

  /** Revokes a device and every refresh token it holds. Callers also close its sockets. */
  revokeDevice(id: string, now = Date.now()): void {
    this.tx(() => {
      this.stmt("UPDATE devices SET state = 'revoked', revoked_at = ? WHERE id = ? AND state != 'revoked'").run(now, id);
      this.stmt('UPDATE refresh_tokens SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL').run(now, id);
    });
  }

  insertRefresh(
    input: { deviceId: string; familyId: string; tokenHash: string; expiresAt: number; parentId?: string | null },
    now = Date.now(),
  ): void {
    this.stmt(
      'INSERT INTO refresh_tokens (id, device_id, family_id, token_hash, created_at, expires_at, parent_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(randomId(), input.deviceId, input.familyId, input.tokenHash, now, input.expiresAt, input.parentId ?? null);
  }

  /** The live (not replaced or revoked) token issued in exchange for `parentId`, if any. */
  refreshChild(parentId: string): RefreshRow | undefined {
    return this.stmt(
      'SELECT * FROM refresh_tokens WHERE parent_id = ? AND replaced_at IS NULL AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1',
    ).get(parentId) as RefreshRow | undefined;
  }

  markRefreshReplaced(id: string, now = Date.now()): void {
    this.stmt('UPDATE refresh_tokens SET replaced_at = ? WHERE id = ?').run(now, id);
  }

  refreshByHash(tokenHash: string): RefreshRow | undefined {
    return this.stmt('SELECT * FROM refresh_tokens WHERE token_hash = ?').get(tokenHash) as RefreshRow | undefined;
  }

  /** Returns false if the token was already used (a concurrent or replayed refresh). */
  markRefreshUsed(id: string, now = Date.now()): boolean {
    return this.stmt('UPDATE refresh_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL').run(now, id).changes === 1;
  }

  revokeFamily(familyId: string, now = Date.now()): void {
    this.stmt('UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL').run(now, familyId);
  }

  // ---- passkeys (looked up by credential ID during passkey sign-in) ----

  passkeyByCredentialId(credentialId: string): PasskeyRow | undefined {
    return this.stmt('SELECT * FROM passkeys WHERE credential_id = ?').get(credentialId) as PasskeyRow | undefined;
  }

  updatePasskeyCounter(id: string, counter: number, now = Date.now()): void {
    this.stmt('UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?').run(counter, now, id);
  }

  // ---- quotas ----

  quotaOverrides(scope: string): QuotaPatch {
    const row = this.stmt('SELECT * FROM quotas WHERE scope = ?').get(scope) as QuotaRow | undefined;
    const out: QuotaPatch = {};
    for (const [key, col] of Object.entries(QUOTA_COLUMNS) as [keyof Quota, keyof QuotaRow][]) {
      out[key] = (row?.[col] as number | null | undefined) ?? null;
    }
    return out;
  }

  setQuota(scope: string, patch: QuotaPatch): void {
    const ceiling = this.config.maxBlobBytesCeiling;
    if (patch.maxBlobBytes != null && patch.maxBlobBytes > ceiling) {
      throw new ApiError(400, ErrorCode.BadRequest, `maxBlobBytes can't exceed the server limit of ${ceiling} bytes (STICKEEZ_MAX_BLOB_KB)`);
    }
    // Only fields present in the patch change; `null` clears an override, absent leaves it alone.
    const next = this.quotaOverrides(scope);
    for (const [key, value] of Object.entries(patch) as [keyof Quota, number | null | undefined][]) {
      if (value !== undefined) next[key] = value;
    }
    this.stmt(
      `INSERT INTO quotas (scope, max_bytes, max_blobs, max_blob_bytes, max_devices, push_per_minute) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope) DO UPDATE SET max_bytes = excluded.max_bytes, max_blobs = excluded.max_blobs,
         max_blob_bytes = excluded.max_blob_bytes, max_devices = excluded.max_devices, push_per_minute = excluded.push_per_minute`,
    ).run(scope, next.maxBytes ?? null, next.maxBlobs ?? null, next.maxBlobBytes ?? null, next.maxDevices ?? null, next.pushPerMinute ?? null);
  }

  /** The user's override, else the admin-set default, else the built-in default. */
  effectiveQuota(userId: string | null): Quota {
    const user = userId ? this.quotaOverrides(userId) : {};
    const def = this.quotaOverrides('default');
    const out = { ...this.config.defaults };
    for (const key of Object.keys(QUOTA_COLUMNS) as (keyof Quota)[]) out[key] = user[key] ?? def[key] ?? out[key];
    out.maxBlobBytes = Math.min(out.maxBlobBytes, this.config.maxBlobBytesCeiling);
    return out;
  }

  // ---- audit log, server keys, meta ----

  audit(e: AuditEvent, now = Date.now()): void {
    this.stmt('INSERT INTO audit_log (user_id, device_id, event, detail, ip, user_agent, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      e.userId ?? null,
      e.deviceId ?? null,
      e.event,
      e.detail ? JSON.stringify(e.detail) : null,
      e.ip ?? null,
      e.userAgent?.slice(0, 256) ?? null,
      now,
    );
  }

  auditFor(userId: string, limit = 100): { event: string; device_id: string | null; detail: string | null; ip: string | null; at: number }[] {
    return this.stmt('SELECT event, device_id, detail, ip, at FROM audit_log WHERE user_id = ? ORDER BY id DESC LIMIT ?').all(
      userId,
      limit,
    ) as { event: string; device_id: string | null; detail: string | null; ip: string | null; at: number }[];
  }

  serverKey(): { id: string; private_jwk: string } | undefined {
    return this.stmt('SELECT id, private_jwk FROM server_keys ORDER BY created_at DESC LIMIT 1').get() as
      | { id: string; private_jwk: string }
      | undefined;
  }

  saveServerKey(id: string, privateJwk: string, now = Date.now()): void {
    this.stmt('INSERT INTO server_keys (id, private_jwk, created_at) VALUES (?, ?, ?)').run(id, privateJwk, now);
  }
}

/** Everything a user owns. Every statement here is filtered by `userId`. */
export class UserScope {
  constructor(
    private readonly store: Store,
    readonly userId: string,
  ) {}

  private stmt(sql: string): Statement {
    return this.store.stmt(sql);
  }

  user(): UserRow {
    const user = this.store.userById(this.userId);
    if (!user) throw new ApiError(401, ErrorCode.Unauthorized, 'Unknown user');
    return user;
  }

  // ---- devices ----

  devices(): DeviceRow[] {
    return this.stmt('SELECT * FROM devices WHERE user_id = ? ORDER BY created_at').all(this.userId) as DeviceRow[];
  }

  device(id: string): DeviceRow | undefined {
    return this.stmt('SELECT * FROM devices WHERE id = ? AND user_id = ?').get(id, this.userId) as DeviceRow | undefined;
  }

  activeDeviceCount(): number {
    return (this.stmt("SELECT COUNT(*) AS n FROM devices WHERE user_id = ? AND state = 'active'").get(this.userId) as { n: number }).n;
  }

  /** Returns false if the device doesn't belong to this user. */
  revokeDevice(id: string, now = Date.now()): boolean {
    if (!this.device(id)) return false;
    this.store.revokeDevice(id, now);
    return true;
  }

  // ---- blobs ----

  push(
    input: { docId: string; kind: BlobKind; epoch: number; coversSeq?: number | undefined; deviceId: string; ciphertext: Buffer },
    now = Date.now(),
  ): { seq: number; usedBytes: number; usedBlobs: number } {
    return this.store.tx(() => {
      const user = this.user();
      const quota = this.store.effectiveQuota(this.userId);
      if (user.key_epoch === null) {
        throw new ApiError(409, ErrorCode.AccountUninitialized, 'Finish setup on your Mac first');
      }
      if (input.epoch !== user.key_epoch) {
        throw new ApiError(409, ErrorCode.WrongEpoch, `Current key epoch is ${user.key_epoch}`);
      }
      const size = input.ciphertext.length;
      if (size > quota.maxBlobBytes) {
        throw new ApiError(413, ErrorCode.BlobTooLarge, `Blob is ${size} bytes; the limit is ${quota.maxBlobBytes}`);
      }
      let removedBytes = 0;
      let removedBlobs = 0;
      if (input.coversSeq !== undefined) {
        if (input.kind !== 'snapshot') throw new ApiError(400, ErrorCode.BadRequest, 'coversSeq is only valid for snapshots');
        if (input.coversSeq > user.head_seq) throw new ApiError(400, ErrorCode.BadRequest, 'coversSeq is ahead of the log');
        const removed = this.stmt(
          'DELETE FROM blobs WHERE user_id = ? AND doc_id = ? AND seq <= ? RETURNING size',
        ).all(this.userId, input.docId, input.coversSeq) as { size: number }[];
        removedBlobs = removed.length;
        removedBytes = removed.reduce((sum, r) => sum + r.size, 0);
      }
      const usedBytes = user.used_bytes - removedBytes + size;
      const usedBlobs = user.used_blobs - removedBlobs + 1;
      // Refuse only growth past a limit, so an account already over quota (e.g. after an admin
      // lowered it) can still compact its way back down.
      const tooBig = usedBytes > quota.maxBytes && usedBytes > user.used_bytes;
      const tooMany = usedBlobs > quota.maxBlobs && usedBlobs > user.used_blobs;
      if (tooBig || tooMany) {
        // Throwing rolls back the compaction above too.
        throw new ApiError(507, ErrorCode.QuotaExceeded, 'Server storage full — contact your admin');
      }
      const seq = user.head_seq + 1;
      this.stmt(
        'INSERT INTO blobs (user_id, seq, doc_id, kind, epoch, device_id, size, ciphertext, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(this.userId, seq, input.docId, input.kind, input.epoch, input.deviceId, size, input.ciphertext, now);
      this.stmt('UPDATE users SET head_seq = ?, used_bytes = ?, used_blobs = ? WHERE id = ?').run(seq, usedBytes, usedBlobs, this.userId);
      return { seq, usedBytes, usedBlobs };
    });
  }

  /**
   * One page of the log: at most `limit` blobs and about PAGE_BYTES of ciphertext (always at least
   * one blob, so a single large blob still gets through).
   */
  pull(after: number, limit: number): { blobs: Blob[]; more: boolean; headSeq: number } {
    const rows = this.stmt(
      'SELECT seq, doc_id, kind, epoch, device_id, ciphertext FROM blobs WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?',
    ).iterate(this.userId, after, limit + 1) as IterableIterator<{
      seq: number;
      doc_id: string;
      kind: BlobKind;
      epoch: number;
      device_id: string;
      ciphertext: Buffer;
    }>;
    const blobs: Blob[] = [];
    let bytes = 0;
    let more = false;
    for (const row of rows) {
      if (blobs.length === limit || (blobs.length > 0 && bytes + row.ciphertext.length > PAGE_BYTES)) {
        more = true;
        break; // ends the iteration, so the remaining rows are never read
      }
      bytes += row.ciphertext.length;
      blobs.push(toBlob(row));
    }
    return { blobs, more, headSeq: this.user().head_seq };
  }

  purge(docId: string): number {
    return this.store.tx(() => {
      const removed = this.stmt('DELETE FROM blobs WHERE user_id = ? AND doc_id = ? RETURNING size').all(this.userId, docId) as {
        size: number;
      }[];
      const bytes = removed.reduce((sum, r) => sum + r.size, 0);
      this.stmt('UPDATE users SET used_bytes = used_bytes - ?, used_blobs = used_blobs - ? WHERE id = ?').run(bytes, removed.length, this.userId);
      return removed.length;
    });
  }

  // ---- key envelopes ----

  envelopes(epoch: number): Envelope[] {
    const rows = this.stmt(
      'SELECT kind, device_id, credential_id, envelope FROM key_envelopes WHERE user_id = ? AND epoch = ? ORDER BY slot',
    ).all(this.userId, epoch) as { kind: Envelope['kind']; device_id: string | null; credential_id: string | null; envelope: string }[];
    return rows.map((r) => ({
      kind: r.kind,
      ...(r.device_id ? { deviceId: r.device_id } : {}),
      ...(r.credential_id ? { credentialId: r.credential_id } : {}),
      envelope: r.envelope,
    }));
  }

  /**
   * Stores wrapped account keys for the current epoch. The first call initializes the account: it
   * must come from a Mac, use epoch 1 and include a recovery envelope (§7.1 "A Mac is required").
   */
  putEnvelopes(epoch: number, envelopes: Envelope[], caller: DeviceRow, now = Date.now()): { initialized: boolean } {
    return this.store.tx(() => {
      const user = this.user();
      let initialized = false;
      if (user.key_epoch === null) {
        if (caller.kind !== 'mac') throw new ApiError(403, ErrorCode.MacRequired, 'Only the Mac app can set up encryption keys');
        if (epoch !== 1) throw new ApiError(409, ErrorCode.WrongEpoch, 'The first key epoch must be 1');
        if (!envelopes.some((e) => e.kind === 'recovery')) {
          throw new ApiError(400, ErrorCode.BadRequest, 'Initial keys must include a recovery envelope');
        }
        this.stmt('UPDATE users SET key_epoch = 1 WHERE id = ? AND key_epoch IS NULL').run(this.userId);
        initialized = true;
      } else if (epoch !== user.key_epoch) {
        throw new ApiError(409, ErrorCode.WrongEpoch, `Current key epoch is ${user.key_epoch}`);
      }
      const upsert = this.stmt(
        `INSERT INTO key_envelopes (user_id, epoch, slot, kind, device_id, credential_id, envelope, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, epoch, slot) DO UPDATE SET envelope = excluded.envelope, updated_at = excluded.updated_at`,
      );
      for (const e of envelopes) {
        let owner = '';
        if (e.kind === 'device') {
          const device = e.deviceId ? this.device(e.deviceId) : undefined;
          if (!device || device.state === 'revoked') throw new ApiError(400, ErrorCode.BadRequest, 'Device envelope needs one of your active devices');
          owner = device.id;
        } else if (e.kind === 'passkey_prf') {
          const passkey = e.credentialId ? this.passkey(e.credentialId) : undefined;
          if (!passkey) throw new ApiError(400, ErrorCode.BadRequest, 'Passkey envelope needs one of your passkeys');
          owner = passkey.credential_id;
        } else if (e.deviceId || e.credentialId) {
          throw new ApiError(400, ErrorCode.BadRequest, 'Recovery envelopes have no device or credential');
        }
        upsert.run(
          this.userId,
          epoch,
          `${e.kind}:${owner}`,
          e.kind,
          e.kind === 'device' ? owner : null,
          e.kind === 'passkey_prf' ? owner : null,
          e.envelope,
          now,
        );
      }
      return { initialized };
    });
  }

  // ---- passkeys ----

  passkeys(): PasskeyRow[] {
    return this.stmt('SELECT * FROM passkeys WHERE user_id = ? ORDER BY created_at').all(this.userId) as PasskeyRow[];
  }

  passkey(credentialId: string): PasskeyRow | undefined {
    return this.stmt('SELECT * FROM passkeys WHERE user_id = ? AND credential_id = ?').get(this.userId, credentialId) as PasskeyRow | undefined;
  }

  addPasskey(
    input: { credentialId: string; publicKey: Uint8Array; counter: number; transports?: string[] | undefined; backedUp: boolean; deviceId: string },
    now = Date.now(),
  ): void {
    this.stmt(
      `INSERT INTO passkeys (id, user_id, credential_id, public_key, sign_count, transports, backed_up, device_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      randomId(),
      this.userId,
      input.credentialId,
      Buffer.from(input.publicKey),
      input.counter,
      input.transports ? JSON.stringify(input.transports) : null,
      input.backedUp ? 1 : 0,
      input.deviceId,
      now,
    );
  }

  deletePasskey(credentialId: string): boolean {
    return this.store.tx(() => {
      const removed = this.stmt('DELETE FROM passkeys WHERE user_id = ? AND credential_id = ?').run(this.userId, credentialId).changes === 1;
      if (removed) this.stmt('DELETE FROM key_envelopes WHERE user_id = ? AND credential_id = ?').run(this.userId, credentialId);
      return removed;
    });
  }
}

function toBlob(r: { seq: number; doc_id: string; kind: BlobKind; epoch: number; device_id: string; ciphertext: Buffer }): Blob {
  return { seq: r.seq, docId: r.doc_id, kind: r.kind, epoch: r.epoch, deviceId: r.device_id, ciphertext: r.ciphertext.toString('base64url') };
}
