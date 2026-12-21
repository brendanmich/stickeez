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
  envelope: B64url.min(1).max(4096),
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
