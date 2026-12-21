/** Every ID stickeez generates (users, devices, docs, invites) is 128 random bits as unpadded base64url. */
export const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/** Unpadded base64url, the encoding for all binary values on the wire. */
export const B64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/**
 * True for canonical unpadded base64url: valid characters, a possible length (not 1 mod 4), and no
 * stray bits in the last character. Each byte string has exactly one canonical encoding.
 */
export function isCanonicalB64url(value: string): boolean {
  if (!B64URL_PATTERN.test(value) || value.length % 4 === 1) return false;
  const rem = value.length % 4;
  if (rem === 0) return true;
  const last = B64URL_ALPHABET.indexOf(value[value.length - 1]!);
  return (last & (rem === 2 ? 0b1111 : 0b11)) === 0;
}

export const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,31}$/;

export function isId(value: string): boolean {
  return ID_PATTERN.test(value);
}

/** Decoded byte length of an unpadded base64url string. */
export function b64urlByteLength(value: string): number {
  return Math.floor((value.length * 3) / 4);
}
