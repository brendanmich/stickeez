// Device sessions (§8.2): a 15-minute EdDSA access JWT plus a rotating refresh token with family
// reuse detection.
import { exportJWK, generateKeyPair, importJWK, jwtVerify, SignJWT, type CryptoKey, type JWK } from 'jose';
import { ErrorCode } from '@stickeez/shared';
import type { Config } from '../config.js';
import type { DeviceRow, Store, UserRow } from '../store.js';
import { ApiError, randomId, randomSecret, sha256 } from '../util.js';

const ALG = 'EdDSA';
const AUDIENCE = 'stickeez';
/**
 * A refresh token presented again within this window, before its successor was ever used, is a
 * retry (the response was lost, or two tabs refreshed at once): the successor is replaced by a new
 * one. Anything else that presents a spent token is treated as theft.
 */
export const REFRESH_GRACE_MS = 60_000;

export type AccessClaims = { userId: string; deviceId: string };
export type IssuedSession = { accessToken: string; accessTokenExpiresAt: number; refreshToken: string };

export type RefreshOutcome =
  | { ok: true; session: IssuedSession; user: UserRow; device: DeviceRow }
  | { ok: false; reason: 'invalid' | 'reuse'; deviceId?: string; userId?: string };

export class TokenService {
  private privateKey!: CryptoKey;
  private publicKey!: CryptoKey;
  private kid!: string;

  constructor(
    private readonly store: Store,
    private readonly config: Config,
  ) {}

  /** Loads the signing key, generating one on first boot. */
  async init(): Promise<void> {
    let row = await this.store.serverKey();
    if (!row) {
      const { privateKey } = await generateKeyPair(ALG, { crv: 'Ed25519', extractable: true });
      row = { id: randomId(), private_jwk: JSON.stringify(await exportJWK(privateKey)) };
      await this.store.saveServerKey(row.id, row.private_jwk);
    }
    const jwk = JSON.parse(row.private_jwk) as JWK;
    const { d: _d, ...publicJwk } = jwk;
    this.privateKey = (await importJWK(jwk, ALG)) as CryptoKey;
    this.publicKey = (await importJWK(publicJwk, ALG)) as CryptoKey;
    this.kid = row.id;
  }

  async signAccess(userId: string, deviceId: string, now = Date.now()): Promise<{ token: string; expiresAt: number }> {
    const exp = Math.floor(now / 1000) + this.config.accessTokenTtlSec;
    const token = await new SignJWT({ did: deviceId })
      .setProtectedHeader({ alg: ALG, kid: this.kid })
      .setSubject(userId)
      .setIssuer(this.config.publicUrl)
      .setAudience(AUDIENCE)
      .setIssuedAt(Math.floor(now / 1000))
      .setExpirationTime(exp)
      .setJti(randomId())
      .sign(this.privateKey);
    return { token, expiresAt: exp * 1000 };
  }

  /** Verifies signature and expiry only; callers still check the device and user in the database. */
  async verifyAccess(token: string): Promise<(AccessClaims & { expiresAt: number }) | null> {
    try {
      const { payload } = await jwtVerify(token, this.publicKey, {
        algorithms: [ALG],
        issuer: this.config.publicUrl,
        audience: AUDIENCE,
      });
      if (typeof payload.sub !== 'string' || typeof payload.did !== 'string' || typeof payload.exp !== 'number') return null;
      return { userId: payload.sub, deviceId: payload.did, expiresAt: payload.exp * 1000 };
    } catch {
      return null;
    }
  }

  /** Starts a new refresh-token family for a freshly signed-in device. */
  async issue(userId: string, deviceId: string, now = Date.now()): Promise<IssuedSession> {
    return this.issueInFamily(userId, deviceId, randomId(), now);
  }

  private async issueInFamily(userId: string, deviceId: string, familyId: string, now: number): Promise<IssuedSession> {
    const refreshToken = await this.insertRefresh(deviceId, familyId, now);
    return this.withAccess(userId, deviceId, refreshToken, now);
  }

  private async insertRefresh(deviceId: string, familyId: string, now: number, parentId?: string): Promise<string> {
    const refreshToken = randomSecret();
    await this.store.insertRefresh(
      { deviceId, familyId, tokenHash: sha256(refreshToken), expiresAt: now + this.config.refreshTokenTtlDays * 86_400_000, parentId },
      now,
    );
    return refreshToken;
  }

  private async withAccess(userId: string, deviceId: string, refreshToken: string, now: number): Promise<IssuedSession> {
    const access = await this.signAccess(userId, deviceId, now);
    return { accessToken: access.token, accessTokenExpiresAt: access.expiresAt, refreshToken };
  }

  /**
   * Rotates a refresh token. Presenting a spent token is theft, which revokes the whole family and
   * its device, except for a retry within REFRESH_GRACE_MS whose successor was never used.
   */
  async rotate(refreshToken: string, now = Date.now()): Promise<RefreshOutcome> {
    // Decided in one transaction with the token's row locked, so two refreshes of the same token
    // (a retry racing the original) are handled one after the other.
    type Refused = Extract<RefreshOutcome, { ok: false }>;
    const decided = await this.store.tx(async (): Promise<Refused | { ok: true; user: UserRow; device: DeviceRow; refreshToken: string }> => {
      const row = await this.store.refreshByHash(sha256(refreshToken), { lock: true });
      if (!row) return { ok: false, reason: 'invalid' };
      const device = await this.store.deviceById(row.device_id);
      if (!device) return { ok: false, reason: 'invalid' };
      const theft = async (): Promise<Refused> => {
        await this.store.revokeFamily(row.family_id, now);
        await this.store.revokeDevice(device.id, now);
        return { ok: false, reason: 'reuse', deviceId: device.id, userId: device.user_id };
      };
      // A token replaced by a retry is only ever presented by whoever didn't do the retry.
      if (row.replaced_at !== null) return theft();
      if (row.revoked_at !== null) return { ok: false, reason: 'invalid' };
      const user = await this.store.userById(device.user_id);
      if (row.expires_at <= now || device.state !== 'active' || !user || user.disabled_at !== null) {
        return { ok: false, reason: 'invalid' };
      }
      if (row.used_at !== null) {
        const child = await this.store.refreshChild(row.id);
        if (now - row.used_at >= REFRESH_GRACE_MS || !child || child.used_at !== null) return theft();
        await this.store.markRefreshReplaced(child.id, now);
      } else {
        await this.store.markRefreshUsed(row.id, now);
      }
      return { ok: true, user, device, refreshToken: await this.insertRefresh(device.id, row.family_id, now, row.id) };
    });
    if (!decided.ok) return decided;
    const { user, device } = decided;
    return { ok: true, session: await this.withAccess(user.id, device.id, decided.refreshToken, now), user, device };
  }

  /** Finds the device a refresh token belongs to without rotating it (used by logout). */
  async deviceForRefresh(refreshToken: string): Promise<DeviceRow | undefined> {
    const row = await this.store.refreshByHash(sha256(refreshToken));
    return row && row.revoked_at === null ? this.store.deviceById(row.device_id) : undefined;
  }
}

export function unauthorized(message = 'Sign in again'): ApiError {
  return new ApiError(401, ErrorCode.Unauthorized, message);
}
