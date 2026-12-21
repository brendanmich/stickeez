/** Every ID stickeez generates (users, devices, docs, invites) is 128 random bits as unpadded base64url. */
export const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/** Unpadded base64url, the encoding for all binary values on the wire. */
export const B64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

export const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,31}$/;

export function isId(value: string): boolean {
  return ID_PATTERN.test(value);
}

/** Decoded byte length of an unpadded base64url string. */
export function b64urlByteLength(value: string): number {
  return Math.floor((value.length * 3) / 4);
}
