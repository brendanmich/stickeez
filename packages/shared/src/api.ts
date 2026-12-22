// HTTP request bodies and responses (IMPLEMENTATION_PLAN.md §7.4).
import { z } from 'zod';
import { USERNAME_PATTERN } from './ids.js';
import { B64url, Epoch, Id } from './protocol.js';

export const MIN_PASSWORD_LENGTH = 12;

export const Username = z
  .string()
  .transform((s) => s.trim().toLowerCase())
  .pipe(z.string().regex(USERNAME_PATTERN));
/** Strength is checked by the server so it can answer with `weak_password`. */
export const Password = z.string().min(1).max(1024);

export const DeviceKind = z.enum(['mac', 'web']);
export type DeviceKind = z.infer<typeof DeviceKind>;

export const DeviceInfo = z.object({
  kind: DeviceKind,
  name: z.string().trim().min(1).max(64),
  /** The device's P-256 key-agreement public key (§8.3), if it has one yet. */
  agreementPub: B64url.max(200).optional(),
});
export type DeviceInfo = z.infer<typeof DeviceInfo>;

export const CreateAccountReq = z.object({
  invite: z.string().min(1).max(64),
  username: Username,
  password: Password,
  device: DeviceInfo,
});
export const LoginReq = z.object({ username: Username, password: Password, device: DeviceInfo });
/** Mac agents send the refresh token in the body; the PWA sends it as an HttpOnly cookie. */
export const RefreshReq = z.object({ refreshToken: z.string().min(1).max(256).optional() }).default({});
export const SetPasswordReq = z.object({ token: z.string().min(1).max(256), password: Password });
export const SetupReq = SetPasswordReq.extend({ username: Username });

export const Role = z.enum(['admin', 'user']);
export type Role = z.infer<typeof Role>;

export type UserInfo = { id: string; username: string; role: Role; initialized: boolean; keyEpoch: number | null };

export type SessionRes = {
  accessToken: string;
  /** Unix milliseconds. */
  accessTokenExpiresAt: number;
  /** Only for Mac devices; web devices get an HttpOnly cookie instead. */
  refreshToken?: string;
  deviceId: string;
  user: UserInfo;
};

export const PasskeyLoginReq = z.object({
  challengeId: z.string().min(1).max(64),
  response: z.record(z.string(), z.unknown()),
  device: DeviceInfo,
});
export const PasskeyRegisterReq = z.object({
  challengeId: z.string().min(1).max(64),
  response: z.record(z.string(), z.unknown()),
});

export const EnvelopeKind = z.enum(['recovery', 'device', 'passkey_prf']);
export const Envelope = z.object({
  kind: EnvelopeKind,
  deviceId: Id.optional(),
  credentialId: B64url.max(1024).optional(),
  envelope: B64url.min(2).max(4096),
});
export type Envelope = z.infer<typeof Envelope>;
export const PutEnvelopesReq = z.object({ epoch: Epoch, envelopes: z.array(Envelope).min(1).max(64) });

export const CreateInviteReq = z
  .object({ role: Role.default('user'), expiresInDays: z.number().int().min(1).max(30).default(7) })
  .default({ role: 'user', expiresInDays: 7 });

/** Quota fields; `null` means "inherit the default". */
export const QuotaPatch = z.object({
  maxBytes: z.number().int().positive().nullable().optional(),
  maxBlobs: z.number().int().positive().nullable().optional(),
  maxBlobBytes: z.number().int().positive().nullable().optional(),
  maxDevices: z.number().int().positive().nullable().optional(),
  pushPerMinute: z.number().int().positive().nullable().optional(),
});
export type QuotaPatch = z.infer<typeof QuotaPatch>;
export type Quota = { maxBytes: number; maxBlobs: number; maxBlobBytes: number; maxDevices: number; pushPerMinute: number };

// ---- pairing a phone with a Mac (§8.4; crypto spec §5) ----

/** How long a pairing stays open, and how many wrong secrets it takes before it closes. */
export const PAIRING_TTL_MS = 10 * 60_000;
export const PAIRING_MAX_FAILURES = 5;

export type PairingStartRes = { pairingId: string; lookup: number; expiresAt: number };
export const PairingResolveReq = z.object({ lookup: z.number().int().min(0).max(0xfffff) });
export const PairingJoinReq = z.object({
  phonePub: B64url.length(87), // 65 bytes
  tag: B64url.length(43), // 32 bytes
  name: z.string().trim().min(1).max(64),
});
export type PairingJoinRes = { claimToken: string };
export const PairingApproveReq = z.object({
  ephPub: B64url.length(87),
  envelope: B64url.min(2).max(1024),
  tag: B64url.length(43),
});
export const PairingClaimReq = z.object({ claimToken: z.string().min(1).max(64) });
export type PairingState = 'open' | 'joined' | 'approved' | 'done' | 'failed' | 'expired';
/** What the Mac sees while it waits for a phone. */
export type PairingStatusRes = { state: PairingState; phonePub?: string; tag?: string; name?: string; expiresAt: number };
/** What the phone gets: keep waiting, the Mac's approval with a session, or a refusal. */
export type PairingClaimRes =
  | { state: 'waiting' }
  | { state: 'approved'; ephPub: string; envelope: string; tag: string; session: SessionRes }
  | { state: 'refused' };
