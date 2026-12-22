// The data-access layer. Anything that belongs to a user goes through `UserScope`, whose every
// query is filtered by that user's ID, so cross-user isolation is enforced here and nowhere else.
import { randomInt } from 'node:crypto';
import { ErrorCode, PAIRING_MAX_FAILURES, PAIRING_TTL_MS } from '@stickeez/shared';
import type { Blob, BlobKind, DeviceInfo, DeviceKind, Envelope, PairingState, Quota, QuotaPatch, Role } from '@stickeez/shared';
import type { Config } from './config.js';
import { isUniqueViolation, type Database } from './db/database.js';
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

export type PairingRow = {
  id: string;
  user_id: string;
  mac_device_id: string;
  lookup: number | null;
  state: 'open' | 'joined' | 'approved' | 'done' | 'failed';
  failures: number;
  phone_pub: string | null;
  join_tag: string | null;
  phone_name: string | null;
  claim_hash: string | null;
  eph_pub: string | null;
  envelope: string | null;
  approve_tag: string | null;
  device_id: string | null;
  created_at: number;
  expires_at: number;
};

/** A pairing's state as clients see it: one that ran out of time reads as expired. */
export function pairingState(p: PairingRow, now = Date.now()): PairingState {
  return p.state !== 'done' && p.state !== 'failed' && p.expires_at <= now ? 'expired' : p.state;
}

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
  constructor(
    readonly db: Database,
    readonly config: Config,
  ) {}

  /**
   * Appended to a SELECT whose rows the transaction then writes back: locks them in Postgres, so
   * concurrent requests for the same user queue up. SQLite transactions are serialized already.
   */
  get forUpdate(): string {
    return this.db.dialect === 'postgres' ? ' FOR UPDATE' : '';
  }

  tx<T>(fn: () => Promise<T>): Promise<T> {
    return this.db.tx(fn);
  }

  forUser(userId: string): UserScope {
    return new UserScope(this, userId);
  }

  // ---- users ----

  async createUser(input: { username: string; passwordHash: string | null; role: Role }, now = Date.now()): Promise<UserRow> {
    const taken = () => new ApiError(409, ErrorCode.UsernameTaken, 'That username is taken. Choose another.');
    if (await this.userByUsername(input.username)) throw taken();
    const id = randomId();
    try {
      await this.db.run('INSERT INTO users (id, username, password_hash, role, created_at, log_id) VALUES (?, ?, ?, ?, ?, ?)', [
        id,
        input.username,
        input.passwordHash,
        input.role,
        now,
        randomId(),
      ]);
    } catch (err) {
      if (isUniqueViolation(err)) throw taken(); // taken between the check and the insert
      throw err;
    }
    return (await this.userById(id))!;
  }

  userById(id: string): Promise<UserRow | undefined> {
    return this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', [id]);
  }

  userByUsername(username: string): Promise<UserRow | undefined> {
    return this.db.get<UserRow>('SELECT * FROM users WHERE username = ?', [username]);
  }

  listUsers(): Promise<(UserRow & { active_devices: number })[]> {
    return this.db.all(
      `SELECT u.*, (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id AND d.state = 'active') AS active_devices
       FROM users u ORDER BY u.created_at`,
    );
  }

  async setDisabled(userId: string, disabled: boolean, now = Date.now()): Promise<void> {
    await this.db.run('UPDATE users SET disabled_at = ? WHERE id = ?', [disabled ? now : null, userId]);
  }

  async setPasswordHash(userId: string, hash: string): Promise<void> {
    await this.db.run('UPDATE users SET password_hash = ? WHERE id = ?', [hash, userId]);
  }

  deleteUser(userId: string): Promise<void> {
    return this.tx(async () => {
      await this.db.run('DELETE FROM users WHERE id = ?', [userId]);
      await this.db.run('DELETE FROM quotas WHERE scope = ?', [userId]);
    });
  }

  async activeAdminCount(): Promise<number> {
    return (await this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled_at IS NULL"))!.n;
  }

  async touchUser(userId: string, now = Date.now()): Promise<void> {
    await this.db.run('UPDATE users SET last_seen_at = ? WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)', [
      now,
      userId,
      now - 60_000,
    ]);
  }

  // ---- invites ----

  async createInvite(input: { codeHash: string; role: Role; createdBy: string | null; expiresAt: number }, now = Date.now()): Promise<string> {
    const id = randomId();
    await this.db.run('INSERT INTO invites (id, code_hash, created_by, role, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)', [
      id,
      input.codeHash,
      input.createdBy,
      input.role,
      now,
      input.expiresAt,
    ]);
    return id;
  }

  usableInvite(codeHash: string, now = Date.now()): Promise<InviteRow | undefined> {
    return this.db.get<InviteRow>(
      'SELECT * FROM invites WHERE code_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?',
      [codeHash, now],
    );
  }

  /** Returns false if someone else used the invite first. */
  async markInviteUsed(id: string, userId: string, now = Date.now()): Promise<boolean> {
    return (await this.db.run('UPDATE invites SET used_by = ?, used_at = ? WHERE id = ? AND used_at IS NULL', [userId, now, id])) === 1;
  }

  listInvites(): Promise<InviteRow[]> {
    return this.db.all<InviteRow>('SELECT * FROM invites ORDER BY created_at DESC');
  }

  async revokeInvite(id: string, now = Date.now()): Promise<boolean> {
    return (await this.db.run('UPDATE invites SET revoked_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL', [now, id])) === 1;
  }

  // ---- one-time password links ----

  createPasswordToken(
    input: { tokenHash: string; purpose: 'setup' | 'reset'; userId: string | null; expiresAt: number },
    now = Date.now(),
  ): Promise<void> {
    return this.tx(async () => {
      if (input.purpose === 'setup') await this.db.run("DELETE FROM password_tokens WHERE purpose = 'setup'");
      else await this.db.run("DELETE FROM password_tokens WHERE purpose = 'reset' AND user_id = ?", [input.userId]);
      await this.db.run('INSERT INTO password_tokens (token_hash, purpose, user_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)', [
        input.tokenHash,
        input.purpose,
        input.userId,
        now,
        input.expiresAt,
      ]);
    });
  }

  /** Marks the link used and returns it, or undefined if it's unknown, used or expired. */
  consumePasswordToken(tokenHash: string, purpose: 'setup' | 'reset', now = Date.now()): Promise<{ user_id: string | null } | undefined> {
    return this.db.get(
      `UPDATE password_tokens SET used_at = ?
       WHERE token_hash = ? AND purpose = ? AND used_at IS NULL AND expires_at > ?
       RETURNING user_id`,
      [now, tokenHash, purpose, now],
    );
  }

  /** Why a link can't be used, for a helpful message. Never says whether an unknown token exists. */
  async passwordTokenState(tokenHash: string, purpose: 'setup' | 'reset', now = Date.now()): Promise<'expired' | 'used' | 'unknown'> {
    const row = await this.db.get<{ used_at: number | null; expires_at: number }>(
      'SELECT used_at, expires_at FROM password_tokens WHERE token_hash = ? AND purpose = ?',
      [tokenHash, purpose],
    );
    if (!row) return 'unknown';
    if (row.used_at !== null) return 'used';
    return row.expires_at <= now ? 'expired' : 'unknown';
  }

  // ---- pairing a phone (§8.4). The server relays; it never learns the secret. ----

  /** Opens a pairing for a Mac, with a free 20-bit lookup ID for the typed code. */
  async startPairing(userId: string, macDeviceId: string, now = Date.now()): Promise<PairingRow> {
    // Free the lookup IDs of pairings that can no longer be joined, and forget day-old ones.
    await this.db.run('UPDATE pairings SET lookup = NULL WHERE lookup IS NOT NULL AND expires_at <= ?', [now]);
    await this.db.run('DELETE FROM pairings WHERE created_at < ?', [now - 86_400_000]);
    for (let attempt = 0; ; attempt++) {
      const id = randomId();
      const lookup = randomInt(0, 1 << 20);
      try {
        await this.db.run(
          "INSERT INTO pairings (id, user_id, mac_device_id, lookup, state, created_at, expires_at) VALUES (?, ?, ?, ?, 'open', ?, ?)",
          [id, userId, macDeviceId, lookup, now, now + PAIRING_TTL_MS],
        );
        return (await this.pairing(id))!;
      } catch (err) {
        if (!isUniqueViolation(err) || attempt >= 20) throw err;
      }
    }
  }

  pairing(id: string): Promise<PairingRow | undefined> {
    return this.db.get<PairingRow>('SELECT * FROM pairings WHERE id = ?', [id]);
  }

  /** The open pairing a typed code's lookup ID points to. */
  pairingByLookup(lookup: number, now = Date.now()): Promise<PairingRow | undefined> {
    return this.db.get<PairingRow>("SELECT * FROM pairings WHERE lookup = ? AND state = 'open' AND expires_at > ?", [lookup, now]);
  }

  /** A phone joins an open pairing. One phone at a time: false if it isn't open. */
  async joinPairing(id: string, join: { phonePub: string; tag: string; name: string; claimHash: string }, now = Date.now()): Promise<boolean> {
    const changed = await this.db.run(
      `UPDATE pairings SET state = 'joined', phone_pub = ?, join_tag = ?, phone_name = ?, claim_hash = ?
       WHERE id = ? AND state = 'open' AND expires_at > ?`,
      [join.phonePub, join.tag, join.name, join.claimHash, id, now],
    );
    return changed === 1;
  }

  /** The Mac verified the phone's tag and wrapped the account key for it. */
  async approvePairing(id: string, userId: string, approval: { ephPub: string; envelope: string; tag: string }, now = Date.now()): Promise<boolean> {
    const changed = await this.db.run(
      `UPDATE pairings SET state = 'approved', eph_pub = ?, envelope = ?, approve_tag = ?
       WHERE id = ? AND user_id = ? AND state = 'joined' AND expires_at > ?`,
      [approval.ephPub, approval.envelope, approval.tag, id, userId, now],
    );
    return changed === 1;
  }

  /**
   * The phone's tag was wrong (it doesn't know the secret). The pairing reopens for another try,
   * and closes for good after PAIRING_MAX_FAILURES, so the secret can't be guessed online.
   */
  rejectPairingJoin(id: string, userId: string, now = Date.now()): Promise<PairingRow | undefined> {
    return this.tx(async () => {
      const p = await this.db.get<PairingRow>(`SELECT * FROM pairings WHERE id = ? AND user_id = ?${this.forUpdate}`, [id, userId]);
      if (!p || p.state !== 'joined' || p.expires_at <= now) return p;
      const failures = p.failures + 1;
      const failed = failures >= PAIRING_MAX_FAILURES;
      await this.db.run(
        `UPDATE pairings SET failures = ?, state = ?, lookup = ?,
           phone_pub = NULL, join_tag = NULL, phone_name = NULL, claim_hash = NULL WHERE id = ?`,
        [failures, failed ? 'failed' : 'open', failed ? null : p.lookup, id],
      );
      return this.pairing(id);
    });
  }

  /** Closes a pairing nobody has been approved on yet (an approved phone keeps its claim). */
  cancelPairing(id: string, userId: string): Promise<number> {
    return this.db.run("UPDATE pairings SET state = 'failed', lookup = NULL WHERE id = ? AND user_id = ? AND state IN ('open', 'joined')", [id, userId]);
  }

  /**
   * The phone collects the result with the token it got when joining. Once approved, this creates
   * its device (once) and ends the pairing.
   */
  claimPairing(claimHash: string, now = Date.now()): Promise<{ pairing: PairingRow; device?: DeviceRow } | undefined> {
    return this.tx(async () => {
      const p = await this.db.get<PairingRow>(`SELECT * FROM pairings WHERE claim_hash = ?${this.forUpdate}`, [claimHash]);
      if (!p || p.expires_at <= now) return p && { pairing: p };
      // Claimed already, and the answer may have been lost on the way: the same token gets the same
      // device again (a fresh session), never a second one. Until the pairing expires.
      if (p.state === 'done') {
        const device = p.device_id ? await this.deviceById(p.device_id) : undefined;
        return device?.state === 'active' ? { pairing: p, device } : { pairing: p };
      }
      if (p.state !== 'approved') return { pairing: p };
      const user = await this.forUser(p.user_id).user({ lock: true });
      if (user.disabled_at !== null) throw new ApiError(403, ErrorCode.Forbidden, 'This account is disabled. Ask your server admin.');
      const device = await this.createDevice(p.user_id, { kind: 'web', name: p.phone_name!, agreementPub: p.phone_pub! }, 'active', now);
      await this.db.run("UPDATE pairings SET state = 'done', lookup = NULL, device_id = ? WHERE id = ?", [device.id, p.id]);
      return { pairing: { ...p, state: 'done', device_id: device.id }, device };
    });
  }

  // ---- devices and refresh tokens (looked up by ID while authenticating) ----

  deviceById(id: string): Promise<DeviceRow | undefined> {
    return this.db.get<DeviceRow>('SELECT * FROM devices WHERE id = ?', [id]);
  }

  createDevice(userId: string, info: DeviceInfo, state: DeviceState = 'active', now = Date.now()): Promise<DeviceRow> {
    return this.tx(async () => {
      await this.forUser(userId).user({ lock: true }); // two sign-ins at once can't both take the last slot
      const quota = await this.effectiveQuota(userId);
      if (state !== 'revoked' && (await this.forUser(userId).activeDeviceCount()) >= quota.maxDevices) {
        throw new ApiError(403, ErrorCode.DeviceLimit, `This account already has ${quota.maxDevices} devices, the most it can have. Remove one first.`);
      }
      const id = randomId();
      await this.db.run(
        'INSERT INTO devices (id, user_id, kind, name, state, agreement_pub, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [id, userId, info.kind, info.name, state, info.agreementPub ?? null, now, now],
      );
      return (await this.deviceById(id))!;
    });
  }

  async touchDevice(id: string, now = Date.now()): Promise<void> {
    await this.db.run('UPDATE devices SET last_seen_at = ? WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)', [now, id, now - 60_000]);
  }

  /** Revokes a device and every refresh token it holds. Callers also close its sockets. */
  revokeDevice(id: string, now = Date.now()): Promise<void> {
    return this.tx(async () => {
      await this.db.run("UPDATE devices SET state = 'revoked', revoked_at = ? WHERE id = ? AND state != 'revoked'", [now, id]);
      await this.db.run('UPDATE refresh_tokens SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL', [now, id]);
    });
  }

  async insertRefresh(
    input: { deviceId: string; familyId: string; tokenHash: string; expiresAt: number; parentId?: string | null },
    now = Date.now(),
  ): Promise<void> {
    await this.db.run(
      'INSERT INTO refresh_tokens (id, device_id, family_id, token_hash, created_at, expires_at, parent_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [randomId(), input.deviceId, input.familyId, input.tokenHash, now, input.expiresAt, input.parentId ?? null],
    );
  }

  /** The live (not replaced or revoked) token issued in exchange for `parentId`, if any. */
  refreshChild(parentId: string): Promise<RefreshRow | undefined> {
    return this.db.get<RefreshRow>(
      'SELECT * FROM refresh_tokens WHERE parent_id = ? AND replaced_at IS NULL AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1',
      [parentId],
    );
  }

  async markRefreshReplaced(id: string, now = Date.now()): Promise<void> {
    await this.db.run('UPDATE refresh_tokens SET replaced_at = ? WHERE id = ?', [now, id]);
  }

  /** With `lock`, inside a transaction: holds the token's row until it ends (see forUpdate). */
  refreshByHash(tokenHash: string, opts: { lock?: boolean } = {}): Promise<RefreshRow | undefined> {
    return this.db.get<RefreshRow>(`SELECT * FROM refresh_tokens WHERE token_hash = ?${opts.lock ? this.forUpdate : ''}`, [tokenHash]);
  }

  /** Returns false if the token was already used (a concurrent or replayed refresh). */
  async markRefreshUsed(id: string, now = Date.now()): Promise<boolean> {
    return (await this.db.run('UPDATE refresh_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL', [now, id])) === 1;
  }

  async revokeFamily(familyId: string, now = Date.now()): Promise<void> {
    await this.db.run('UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL', [now, familyId]);
  }

  // ---- passkeys (looked up by credential ID during passkey sign-in) ----

  passkeyByCredentialId(credentialId: string): Promise<PasskeyRow | undefined> {
    return this.db.get<PasskeyRow>('SELECT * FROM passkeys WHERE credential_id = ?', [credentialId]);
  }

  async updatePasskeyCounter(id: string, counter: number, now = Date.now()): Promise<void> {
    await this.db.run('UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?', [counter, now, id]);
  }

  // ---- quotas ----

  async quotaOverrides(scope: string): Promise<QuotaPatch> {
    const row = await this.db.get<QuotaRow>('SELECT * FROM quotas WHERE scope = ?', [scope]);
    const out: QuotaPatch = {};
    for (const [key, col] of Object.entries(QUOTA_COLUMNS) as [keyof Quota, keyof QuotaRow][]) {
      out[key] = (row?.[col] as number | null | undefined) ?? null;
    }
    return out;
  }

  async setQuota(scope: string, patch: QuotaPatch): Promise<void> {
    const ceiling = this.config.maxBlobBytesCeiling;
    if (patch.maxBlobBytes != null && patch.maxBlobBytes > ceiling) {
      throw new ApiError(400, ErrorCode.BadRequest, `maxBlobBytes can't exceed the server limit of ${ceiling} bytes (STICKEEZ_MAX_BLOB_KB).`);
    }
    await this.tx(async () => {
      // Only fields present in the patch change; `null` clears an override, absent leaves it alone.
      const next = await this.quotaOverrides(scope);
      for (const [key, value] of Object.entries(patch) as [keyof Quota, number | null | undefined][]) {
        if (value !== undefined) next[key] = value;
      }
      await this.db.run(
        `INSERT INTO quotas (scope, max_bytes, max_blobs, max_blob_bytes, max_devices, push_per_minute) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET max_bytes = excluded.max_bytes, max_blobs = excluded.max_blobs,
           max_blob_bytes = excluded.max_blob_bytes, max_devices = excluded.max_devices, push_per_minute = excluded.push_per_minute`,
        [scope, next.maxBytes ?? null, next.maxBlobs ?? null, next.maxBlobBytes ?? null, next.maxDevices ?? null, next.pushPerMinute ?? null],
      );
    });
  }

  /** The user's override, else the admin-set default, else the built-in default. */
  async effectiveQuota(userId: string | null): Promise<Quota> {
    const user = userId ? await this.quotaOverrides(userId) : {};
    const def = await this.quotaOverrides('default');
    const out = { ...this.config.defaults };
    for (const key of Object.keys(QUOTA_COLUMNS) as (keyof Quota)[]) out[key] = user[key] ?? def[key] ?? out[key];
    out.maxBlobBytes = Math.min(out.maxBlobBytes, this.config.maxBlobBytesCeiling);
    return out;
  }

  // ---- audit log, server keys, meta ----

  async audit(e: AuditEvent, now = Date.now()): Promise<void> {
    await this.db.run('INSERT INTO audit_log (user_id, device_id, event, detail, ip, user_agent, at) VALUES (?, ?, ?, ?, ?, ?, ?)', [
      e.userId ?? null,
      e.deviceId ?? null,
      e.event,
      e.detail ? JSON.stringify(e.detail) : null,
      e.ip ?? null,
      e.userAgent?.slice(0, 256) ?? null,
      now,
    ]);
  }

  auditFor(userId: string, limit = 100): Promise<{ event: string; device_id: string | null; detail: string | null; ip: string | null; at: number }[]> {
    return this.db.all('SELECT event, device_id, detail, ip, at FROM audit_log WHERE user_id = ? ORDER BY id DESC LIMIT ?', [userId, limit]);
  }

  serverKey(): Promise<{ id: string; private_jwk: string } | undefined> {
    return this.db.get('SELECT id, private_jwk FROM server_keys ORDER BY created_at DESC LIMIT 1');
  }

  async saveServerKey(id: string, privateJwk: string, now = Date.now()): Promise<void> {
    await this.db.run('INSERT INTO server_keys (id, private_jwk, created_at) VALUES (?, ?, ?)', [id, privateJwk, now]);
  }
}

/** Everything a user owns. Every statement here is filtered by `userId`. */
export class UserScope {
  constructor(
    private readonly store: Store,
    readonly userId: string,
  ) {}

  private get db(): Database {
    return this.store.db;
  }

  /** With `lock`, inside a transaction: holds the user's row until it ends (see Store.forUpdate). */
  async user(opts: { lock?: boolean } = {}): Promise<UserRow> {
    const user = opts.lock
      ? await this.db.get<UserRow>(`SELECT * FROM users WHERE id = ?${this.store.forUpdate}`, [this.userId])
      : await this.store.userById(this.userId);
    if (!user) throw new ApiError(401, ErrorCode.Unauthorized, "That account doesn't exist. Sign in again.");
    return user;
  }

  // ---- devices ----

  devices(): Promise<DeviceRow[]> {
    return this.db.all<DeviceRow>('SELECT * FROM devices WHERE user_id = ? ORDER BY created_at', [this.userId]);
  }

  device(id: string): Promise<DeviceRow | undefined> {
    return this.db.get<DeviceRow>('SELECT * FROM devices WHERE id = ? AND user_id = ?', [id, this.userId]);
  }

  async activeDeviceCount(): Promise<number> {
    return (await this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM devices WHERE user_id = ? AND state = 'active'", [this.userId]))!.n;
  }

  /** Returns false if the device doesn't belong to this user. */
  async revokeDevice(id: string, now = Date.now()): Promise<boolean> {
    if (!(await this.device(id))) return false;
    await this.store.revokeDevice(id, now);
    return true;
  }

  // ---- blobs ----

  push(
    input: { docId: string; kind: BlobKind; epoch: number; coversSeq?: number | undefined; deviceId: string; ciphertext: Buffer },
    now = Date.now(),
  ): Promise<{ seq: number; usedBytes: number; usedBlobs: number }> {
    return this.store.tx(async () => {
      const user = await this.user({ lock: true }); // pushes for one user get consecutive seqs
      const quota = await this.store.effectiveQuota(this.userId);
      if (user.key_epoch === null) {
        throw new ApiError(409, ErrorCode.AccountUninitialized, 'Finish setting up Stickeez on your Mac first.');
      }
      if (input.epoch !== user.key_epoch) {
        throw new ApiError(409, ErrorCode.WrongEpoch, `Current key epoch is ${user.key_epoch}.`);
      }
      const size = input.ciphertext.length;
      if (size > quota.maxBlobBytes) {
        throw new ApiError(413, ErrorCode.BlobTooLarge, `This change is too large (${size} bytes; the limit is ${quota.maxBlobBytes}).`);
      }
      let removedBytes = 0;
      let removedBlobs = 0;
      if (input.coversSeq !== undefined) {
        if (input.kind !== 'snapshot') throw new ApiError(400, ErrorCode.BadRequest, 'coversSeq is only valid for snapshots.');
        if (input.coversSeq > user.head_seq) throw new ApiError(400, ErrorCode.BadRequest, 'coversSeq is ahead of the log.');
        const removed = await this.db.all<{ size: number }>('DELETE FROM blobs WHERE user_id = ? AND doc_id = ? AND seq <= ? RETURNING size', [
          this.userId,
          input.docId,
          input.coversSeq,
        ]);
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
        throw new ApiError(507, ErrorCode.QuotaExceeded, 'The server is out of storage. Ask your server admin.');
      }
      const seq = user.head_seq + 1;
      await this.db.run(
        'INSERT INTO blobs (user_id, seq, doc_id, kind, epoch, device_id, size, ciphertext, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [this.userId, seq, input.docId, input.kind, input.epoch, input.deviceId, size, input.ciphertext, now],
      );
      await this.db.run('UPDATE users SET head_seq = ?, used_bytes = ?, used_blobs = ? WHERE id = ?', [seq, usedBytes, usedBlobs, this.userId]);
      return { seq, usedBytes, usedBlobs };
    });
  }

  /**
   * One page of the log: at most `limit` blobs and about PAGE_BYTES of ciphertext (always at least
   * one blob, so a single large blob still gets through). Sizes are read first, so only the
   * ciphertext that fits the page is ever loaded.
   */
  async pull(after: number, limit: number): Promise<{ blobs: Blob[]; more: boolean; headSeq: number }> {
    const sizes = await this.db.all<{ seq: number; size: number }>(
      'SELECT seq, size FROM blobs WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?',
      [this.userId, after, limit + 1],
    );
    let count = 0;
    let bytes = 0;
    for (const row of sizes) {
      if (count === limit || (count > 0 && bytes + row.size > PAGE_BYTES)) break;
      bytes += row.size;
      count++;
    }
    const more = count < sizes.length;
    const rows =
      count === 0
        ? []
        : await this.db.all<{ seq: number; doc_id: string; kind: BlobKind; epoch: number; device_id: string; ciphertext: Buffer }>(
            'SELECT seq, doc_id, kind, epoch, device_id, ciphertext FROM blobs WHERE user_id = ? AND seq > ? AND seq <= ? ORDER BY seq',
            [this.userId, after, sizes[count - 1]!.seq],
          );
    return { blobs: rows.map(toBlob), more, headSeq: (await this.user()).head_seq };
  }

  purge(docId: string): Promise<number> {
    return this.store.tx(async () => {
      const removed = await this.db.all<{ size: number }>('DELETE FROM blobs WHERE user_id = ? AND doc_id = ? RETURNING size', [this.userId, docId]);
      const bytes = removed.reduce((sum, r) => sum + r.size, 0);
      await this.db.run('UPDATE users SET used_bytes = used_bytes - ?, used_blobs = used_blobs - ? WHERE id = ?', [bytes, removed.length, this.userId]);
      return removed.length;
    });
  }

  // ---- key envelopes ----

  async envelopes(epoch: number): Promise<Envelope[]> {
    const rows = await this.db.all<{ kind: Envelope['kind']; device_id: string | null; credential_id: string | null; envelope: string }>(
      'SELECT kind, device_id, credential_id, envelope FROM key_envelopes WHERE user_id = ? AND epoch = ? ORDER BY slot',
      [this.userId, epoch],
    );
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
  putEnvelopes(epoch: number, envelopes: Envelope[], caller: DeviceRow, now = Date.now()): Promise<{ initialized: boolean }> {
    return this.store.tx(async () => {
      const user = await this.user({ lock: true });
      let initialized = false;
      if (user.key_epoch === null) {
        if (caller.kind !== 'mac') throw new ApiError(403, ErrorCode.MacRequired, 'Only the Mac app can set up encryption keys.');
        if (epoch !== 1) throw new ApiError(409, ErrorCode.WrongEpoch, 'The first key epoch must be 1.');
        if (!envelopes.some((e) => e.kind === 'recovery')) {
          throw new ApiError(400, ErrorCode.BadRequest, 'Initial keys must include a recovery envelope.');
        }
        await this.db.run('UPDATE users SET key_epoch = 1 WHERE id = ? AND key_epoch IS NULL', [this.userId]);
        initialized = true;
      } else if (epoch !== user.key_epoch) {
        throw new ApiError(409, ErrorCode.WrongEpoch, `Current key epoch is ${user.key_epoch}.`);
      }
      for (const e of envelopes) {
        let owner = '';
        if (e.kind === 'device') {
          const device = e.deviceId ? await this.device(e.deviceId) : undefined;
          if (!device || device.state === 'revoked') throw new ApiError(400, ErrorCode.BadRequest, 'A device envelope needs one of your active devices.');
          owner = device.id;
        } else if (e.kind === 'passkey_prf') {
          const passkey = e.credentialId ? await this.passkey(e.credentialId) : undefined;
          if (!passkey) throw new ApiError(400, ErrorCode.BadRequest, 'A passkey envelope needs one of your passkeys.');
          owner = passkey.credential_id;
        } else if (e.deviceId || e.credentialId) {
          throw new ApiError(400, ErrorCode.BadRequest, 'A recovery envelope has no device or credential.');
        } else if (!initialized) {
          // Replacing it would silently invalidate the recovery key the user saved (and two Macs
          // setting up at once would end up with different account keys). Resending the same one
          // is fine: an interrupted setup retries.
          const existing = await this.db.get<{ envelope: string }>(
            "SELECT envelope FROM key_envelopes WHERE user_id = ? AND epoch = ? AND slot = 'recovery:'",
            [this.userId, epoch],
          );
          if (existing && existing.envelope !== e.envelope) {
            throw new ApiError(409, ErrorCode.AlreadyInitialized, 'This account already has a recovery key.');
          }
        }
        await this.db.run(
          `INSERT INTO key_envelopes (user_id, epoch, slot, kind, device_id, credential_id, envelope, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, epoch, slot) DO UPDATE SET envelope = excluded.envelope, updated_at = excluded.updated_at`,
          [
            this.userId,
            epoch,
            `${e.kind}:${owner}`,
            e.kind,
            e.kind === 'device' ? owner : null,
            e.kind === 'passkey_prf' ? owner : null,
            e.envelope,
            now,
          ],
        );
      }
      return { initialized };
    });
  }

  // ---- passkeys ----

  passkeys(): Promise<PasskeyRow[]> {
    return this.db.all<PasskeyRow>('SELECT * FROM passkeys WHERE user_id = ? ORDER BY created_at', [this.userId]);
  }

  passkey(credentialId: string): Promise<PasskeyRow | undefined> {
    return this.db.get<PasskeyRow>('SELECT * FROM passkeys WHERE user_id = ? AND credential_id = ?', [this.userId, credentialId]);
  }

  async addPasskey(
    input: { credentialId: string; publicKey: Uint8Array; counter: number; transports?: string[] | undefined; backedUp: boolean; deviceId: string },
    now = Date.now(),
  ): Promise<void> {
    await this.db.run(
      `INSERT INTO passkeys (id, user_id, credential_id, public_key, sign_count, transports, backed_up, device_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        randomId(),
        this.userId,
        input.credentialId,
        Buffer.from(input.publicKey),
        input.counter,
        input.transports ? JSON.stringify(input.transports) : null,
        input.backedUp ? 1 : 0,
        input.deviceId,
        now,
      ],
    );
  }

  deletePasskey(credentialId: string): Promise<boolean> {
    return this.store.tx(async () => {
      const removed = (await this.db.run('DELETE FROM passkeys WHERE user_id = ? AND credential_id = ?', [this.userId, credentialId])) === 1;
      if (removed) await this.db.run('DELETE FROM key_envelopes WHERE user_id = ? AND credential_id = ?', [this.userId, credentialId]);
      return removed;
    });
  }
}

function toBlob(r: { seq: number; doc_id: string; kind: BlobKind; epoch: number; device_id: string; ciphertext: Buffer }): Blob {
  return { seq: r.seq, docId: r.doc_id, kind: r.kind, epoch: r.epoch, deviceId: r.device_id, ciphertext: r.ciphertext.toString('base64url') };
}
