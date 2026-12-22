// Getting this phone an account key (plan §8.4): pairing with the Mac, or signing in (passkey or
// password) and unlocking with the passkey's PRF output or the recovery key. The raw key exists
// in memory only during onboarding; what's stored is a non-extractable WebCrypto key.
import {
  b64u,
  fromB64u,
  generateKeyPair,
  importAccountKey,
  openPairing,
  pairingJoinTag,
  parsePairingCode,
  parsePairingQr,
  parseRecoveryKey,
  unwrapForPasskey,
  unwrapRecovery,
  wrapForPasskey,
  type KeyPair,
} from '@stickeez/crypto';
import type { PairingClaimRes, SessionRes } from '@stickeez/shared';
import { ApiError, authed, call, clearSession, setSession } from './api.js';
import * as idb from './idb.js';
import type { Account } from './sync.js';
import * as webauthn from './webauthn.js';

export function deviceName(): string {
  const ua = navigator.userAgent;
  return /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android phone' : 'Web browser';
}

export function loadAccount(): Promise<Account | undefined> {
  return idb.get<Account>('kv', 'account');
}

/** A device key and the account key, stored together: the phone is set up. */
async function saveAccount(session: SessionRes, device: KeyPair, rawAk: Uint8Array, epoch: number): Promise<Account> {
  const existing = await loadAccount();
  // Someone else's data must never mix with this account's.
  if (existing && existing.userId !== session.user.id) await idb.wipe();
  const account: Account = {
    userId: session.user.id,
    username: session.user.username,
    deviceId: session.deviceId,
    deviceName: deviceName(),
    epoch,
    ak: await importAccountKey(rawAk),
    deviceKey: device.privateKey,
    devicePub: device.publicKey,
  };
  await idb.put('kv', 'account', account);
  void navigator.storage?.persist?.();
  return account;
}

export type Onboarded = { account: Account; rawAk: Uint8Array };

// ---- pairing with the Mac ----

export type PairInput = { qr: string } | { code: string };

export async function pair(input: PairInput, onWaiting: () => void, signal: AbortSignal): Promise<Onboarded> {
  let pairingId: string, secret: Uint8Array;
  if ('qr' in input) ({ pairingId, secret } = parsePairingQr(input.qr.trim()));
  else {
    let code;
    try {
      code = parsePairingCode(input.code);
    } catch {
      throw new Error('A pairing code is 16 letters and digits, like K7QM-3XPD-9RTV-WC4H.');
    }
    secret = code.secret;
    pairingId = (await call<{ pairingId: string }>('POST', '/v1/pairing/resolve', { lookup: code.lookup }).catch(() => {
      throw new Error("That code isn't waiting on your server. Check it, or get a new one on your Mac.");
    })).pairingId;
  }
  const device = await generateKeyPair();
  const tag = await pairingJoinTag(secret, pairingId, device.publicKey);
  const { claimToken } = await call<{ claimToken: string }>('POST', `/v1/pairing/${pairingId}/join`, {
    phonePub: b64u(device.publicKey),
    tag: b64u(tag),
    name: deviceName(),
  });
  onWaiting();
  for (;;) {
    if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
    const r = await call<PairingClaimRes>('POST', '/v1/pairing/claim', { claimToken });
    if (r.state === 'refused') throw new Error("Your Mac didn't accept that code. Check it, or get a new one on your Mac.");
    if (r.state === 'approved') {
      const opened = await openPairing(
        { secret, pairingId, phone: device },
        { ephPub: fromB64u(r.ephPub), envelope: fromB64u(r.envelope), tag: fromB64u(r.tag) },
      );
      if (opened.userId !== r.session.user.id) throw new Error('Your Mac answered for a different account. Get a new code on your Mac and try again.');
      setSession(r.session);
      return { account: await saveAccount(r.session, device, opened.ak, opened.epoch), rawAk: opened.ak };
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

// ---- signing in, then unlocking ----

export type SignedIn = { session: SessionRes; device: KeyPair; passkey?: { credentialId: string; prf?: Uint8Array } };

export async function signInWithPassword(username: string, password: string): Promise<SignedIn> {
  const device = await generateKeyPair();
  const session = await call<SessionRes>('POST', '/v1/auth/login', {
    username,
    password,
    device: { kind: 'web', name: deviceName(), agreementPub: b64u(device.publicKey) },
  });
  setSession(session);
  return { session, device };
}

export async function signInWithPasskey(): Promise<SignedIn> {
  const { challengeId, options } = await call<{ challengeId: string; options: never }>('POST', '/v1/auth/passkey/login/options', {});
  const asserted = await webauthn.get(options);
  const device = await generateKeyPair();
  const session = await call<SessionRes>('POST', '/v1/auth/passkey/login/verify', {
    challengeId,
    response: asserted.response,
    device: { kind: 'web', name: deviceName(), agreementPub: b64u(device.publicKey) },
  });
  setSession(session);
  return { session, device, passkey: { credentialId: asserted.credentialId, ...(asserted.prf ? { prf: asserted.prf } : {}) } };
}

type Envelopes = { epoch: number | null; envelopes: { kind: string; credentialId?: string; envelope: string }[] };

/** Unlocks with the passkey just used, if it has a PRF envelope. Undefined if it can't. */
export async function unlockWithPasskey(s: SignedIn): Promise<Onboarded | undefined> {
  if (!s.passkey?.prf) return undefined;
  const env = await authed<Envelopes>('GET', '/v1/keys/envelopes');
  const e = env.envelopes.find((x) => x.kind === 'passkey_prf' && x.credentialId === s.passkey!.credentialId);
  if (!e || env.epoch === null) return undefined;
  let ak: Uint8Array;
  try {
    ak = await unwrapForPasskey({ userId: s.session.user.id, epoch: env.epoch, credentialId: e.credentialId! }, s.passkey.prf, fromB64u(e.envelope));
  } catch {
    return undefined; // the recovery key still works
  }
  return { account: await saveAccount(s.session, s.device, ak, env.epoch), rawAk: ak };
}

export async function unlockWithRecoveryKey(s: SignedIn, text: string): Promise<Onboarded> {
  let rk: Uint8Array;
  try {
    rk = parseRecoveryKey(text);
  } catch {
    throw new Error('A recovery key is 52 letters and digits in groups of four.');
  }
  const env = await authed<Envelopes>('GET', '/v1/keys/envelopes');
  const e = env.envelopes.find((x) => x.kind === 'recovery');
  if (!e || env.epoch === null) throw new Error('This account has no recovery key on the server. Pair with your Mac instead.');
  const ak = await unwrapRecovery({ userId: s.session.user.id, epoch: env.epoch }, rk, fromB64u(e.envelope)).catch(() => {
    throw new Error("That recovery key doesn't unlock this account.");
  });
  return { account: await saveAccount(s.session, s.device, ak, env.epoch), rawAk: ak };
}

// ---- adding a passkey that can unlock (PRF) ----

/**
 * Registers a passkey and, if the passkey supports PRF, stores the account key wrapped with it, so
 * signing in with that passkey alone unlocks the notes. Returns whether unlocking with it works.
 */
export async function addPasskey(o: Onboarded): Promise<{ unlocks: boolean }> {
  const { challengeId, options } = await authed<{ challengeId: string; options: never }>('POST', '/v1/auth/passkey/register/options');
  const created = await webauthn.create(options);
  await authed('POST', '/v1/auth/passkey/register/verify', { challengeId, response: created.response });
  // The passkey exists from here on. Unlocking with it is a bonus: if any step of that fails or is
  // cancelled, say so instead of offering to create it again (the platform would refuse a second).
  try {
    let prf = created.prf;
    if (!prf && created.prfEnabled) {
      // Some platforms only return the PRF output on sign-in: ask once more for this passkey.
      const { options: login } = await call<{ challengeId: string; options: never }>('POST', '/v1/auth/passkey/login/options', {});
      prf = (await webauthn.get(login, created.credentialId)).prf;
    }
    if (!prf) return { unlocks: false };
    const { userId, epoch } = o.account;
    const envelope = await wrapForPasskey({ userId, epoch, credentialId: created.credentialId }, prf, o.rawAk);
    await authed('PUT', '/v1/keys/envelopes', { epoch, envelopes: [{ kind: 'passkey_prf', credentialId: created.credentialId, envelope: b64u(envelope) }] });
    return { unlocks: true };
  } catch {
    return { unlocks: false };
  }
}

// ---- signing out ----

/**
 * Ends this device's session on the server (which revokes the device). With a dead access token
 * the refresh cookie alone does it. Throws if the server can't be reached, so the phone isn't told
 * it's off the account when it isn't.
 */
export async function endSession(): Promise<void> {
  try {
    await authed('POST', '/v1/auth/logout');
  } catch {
    try {
      await call('POST', '/v1/auth/logout', {});
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        throw new Error("Couldn't reach your server, so this phone is still on your account. Check your connection and try again.");
      }
    }
  } finally {
    clearSession();
  }
}

/** Deletes everything this app stored on the phone (plan §8.6). Stop syncing first. */
export async function wipeLocal(): Promise<void> {
  clearSession();
  await idb.wipe();
  if ('caches' in window) for (const k of await caches.keys()) await caches.delete(k);
}

/** Signs out and deletes local data. `force`: delete even if the server can't be told (revoked). */
export async function signOut(opts: { force?: boolean } = {}): Promise<void> {
  try {
    await endSession();
  } catch (err) {
    if (!opts.force) throw err;
  }
  await wipeLocal();
}

/** Signed in again as the same user on a phone that still has the account key: keep everything. */
export async function rebind(existing: Account, s: SignedIn): Promise<Account | undefined> {
  if (existing.userId !== s.session.user.id) return undefined;
  const account: Account = { ...existing, deviceId: s.session.deviceId, deviceKey: s.device.privateKey, devicePub: s.device.publicKey };
  await idb.put('kv', 'account', account);
  return account;
}
