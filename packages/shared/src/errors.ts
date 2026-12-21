/**
 * Error codes returned by the HTTP API (`{ error: { code, message } }`) and by the sync socket
 * (`{ type: "error", code, message }`). Clients switch on the code; the message is for logs.
 */
export const ErrorCode = {
  BadRequest: 'bad_request',
  Unauthorized: 'unauthorized',
  Forbidden: 'forbidden',
  NotFound: 'not_found',
  Conflict: 'conflict',
  RateLimited: 'rate_limited',
  InvalidCredentials: 'invalid_credentials',
  InvalidInvite: 'invalid_invite',
  UsernameTaken: 'username_taken',
  WeakPassword: 'weak_password',
  AccountUninitialized: 'account_uninitialized',
  AlreadyInitialized: 'already_initialized',
  MacRequired: 'mac_required',
  DeviceLimit: 'device_limit',
  RefreshRace: 'refresh_race',
  QuotaExceeded: 'quota_exceeded',
  BlobTooLarge: 'blob_too_large',
  WrongEpoch: 'wrong_epoch',
  BadOrigin: 'bad_origin',
  LastAdmin: 'last_admin',
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** WebSocket close codes used by `/v1/sync`. */
export const CloseCode = {
  /** Token invalid or expired, device revoked, or user disabled. Re-authenticate before reconnecting. */
  Unauthorized: 4001,
  /** A message didn't match the protocol. */
  BadMessage: 4002,
  /** No `auth` message within the deadline. */
  AuthTimeout: 4008,
} as const;
