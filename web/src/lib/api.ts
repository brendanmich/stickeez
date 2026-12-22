// The server's HTTP API. The access token lives in memory only; the refresh token is an HttpOnly
// cookie the browser sends to /v1/auth (plan §8.2), so a page script can never read it.
import type { SessionRes } from '@stickeez/shared';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
  get offline() {
    return this.status === 0;
  }
}

let access: { token: string; expiresAt: number } | undefined;
let refreshing: Promise<SessionRes> | undefined;
let onSignedOut: (() => void) | undefined;

export function setSession(s: SessionRes): void {
  access = { token: s.accessToken, expiresAt: s.accessTokenExpiresAt };
}

export function clearSession(): void {
  access = undefined;
}

/** Called when the server says this device is signed out (revoked, or the refresh token died). */
export function onSessionLost(f: () => void): void {
  onSignedOut = f;
}

async function raw<T>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiError(0, 'offline', "Couldn't reach the server. Check your connection and try again.");
  }
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? `http_${res.status}`, data?.error?.message ?? `Something went wrong (HTTP ${res.status}). Try again.`);
  return data as T;
}

/** Uses the refresh cookie for a new access token (one request at a time). */
export function refresh(): Promise<SessionRes> {
  return (refreshing ??= raw<SessionRes>('POST', '/v1/auth/refresh', {})
    .then((s) => {
      setSession(s);
      return s;
    })
    .catch((err) => {
      if (err instanceof ApiError && err.status === 401) {
        access = undefined;
        onSignedOut?.();
      }
      throw err;
    })
    .finally(() => (refreshing = undefined)));
}

/** A valid access token, refreshing when it expires within a minute. */
export async function token(): Promise<string> {
  if (access && access.expiresAt - Date.now() > 60_000) return access.token;
  return (await refresh()).accessToken;
}

export function tokenExpiresAt(): number {
  return access?.expiresAt ?? 0;
}

/** An unauthenticated call (sign-in, pairing). */
export function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  return raw<T>(method, path, body);
}

/** An authenticated call; refreshes once and retries if the token was rejected. */
export async function authed<T>(method: string, path: string, body?: unknown): Promise<T> {
  try {
    return await raw<T>(method, path, body, await token());
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 401) throw err;
    access = undefined;
    return raw<T>(method, path, body, await token());
  }
}
