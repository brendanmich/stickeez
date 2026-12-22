// Passkeys (§8.2). Registration needs a signed-in device; sign-in uses discoverable credentials,
// so the phone doesn't need to type a username.
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { ErrorCode } from '@stickeez/shared';
import type { Config } from '../config.js';
import type { PasskeyRow, UserScope } from '../store.js';
import { ApiError, randomId } from '../util.js';

const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_PENDING = 10_000;

type Purpose = 'register' | 'login';
type Pending = { challenge: string; purpose: Purpose; userId: string | null; expiresAt: number };

/**
 * Single-use challenges, in memory (one server process). Sign-in challenges are unauthenticated,
 * so they live in their own pool, and a full pool drops its oldest entry rather than refusing new
 * ones: a flood can't lock real users out, it can only expire the flooder's own challenges.
 */
export class ChallengeStore {
  private readonly pools: Record<Purpose, Map<string, Pending>> = { register: new Map(), login: new Map() };

  put(p: Omit<Pending, 'expiresAt'>, now = Date.now()): string {
    const pool = this.pools[p.purpose];
    if (pool.size >= MAX_PENDING) pool.delete(pool.keys().next().value!);
    const id = randomId();
    pool.set(id, { ...p, expiresAt: now + CHALLENGE_TTL_MS });
    return id;
  }

  take(id: string, purpose: Purpose, userId: string | null, now = Date.now()): string {
    const pool = this.pools[purpose];
    const p = pool.get(id);
    pool.delete(id);
    if (!p || p.expiresAt <= now || p.purpose !== purpose || p.userId !== userId) {
      throw new ApiError(400, ErrorCode.BadRequest, 'The passkey request expired. Try again.');
    }
    return p.challenge;
  }
}

export async function registrationOptions(
  config: Config,
  challenges: ChallengeStore,
  scope: UserScope,
): Promise<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }> {
  const user = await scope.user();
  const options = await generateRegistrationOptions({
    rpName: 'Stickeez',
    rpID: config.rpId,
    userName: user.username,
    userID: new TextEncoder().encode(user.id),
    attestationType: 'none',
    excludeCredentials: (await scope.passkeys()).map((p) => ({ id: p.credential_id, transports: transports(p) })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  return { challengeId: challenges.put({ challenge: options.challenge, purpose: 'register', userId: user.id }), options };
}

export async function verifyRegistration(
  config: Config,
  challenges: ChallengeStore,
  scope: UserScope,
  deviceId: string,
  challengeId: string,
  response: unknown,
): Promise<{ credentialId: string }> {
  const expectedChallenge = challenges.take(challengeId, 'register', scope.userId);
  const result = await verifyRegistrationResponse({
    response: response as RegistrationResponseJSON,
    expectedChallenge,
    expectedOrigin: config.origin,
    expectedRPID: config.rpId,
    requireUserVerification: true,
  }).catch(() => ({ verified: false as const }));
  if (!result.verified) throw new ApiError(400, ErrorCode.BadRequest, "Couldn't verify that passkey. Try again.");
  const { credential, credentialBackedUp } = result.registrationInfo;
  await scope.addPasskey({
    credentialId: credential.id,
    publicKey: credential.publicKey,
    counter: credential.counter,
    transports: credential.transports,
    backedUp: credentialBackedUp,
    deviceId,
  });
  return { credentialId: credential.id };
}

export async function loginOptions(
  config: Config,
  challenges: ChallengeStore,
): Promise<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }> {
  const options = await generateAuthenticationOptions({ rpID: config.rpId, userVerification: 'required' });
  return { challengeId: challenges.put({ challenge: options.challenge, purpose: 'login', userId: null }), options };
}

/** Verifies an assertion against the stored passkey and returns its new signature counter. */
export async function verifyLogin(
  config: Config,
  challenges: ChallengeStore,
  passkey: PasskeyRow | undefined,
  challengeId: string,
  response: unknown,
): Promise<{ passkey: PasskeyRow; newCounter: number }> {
  const expectedChallenge = challenges.take(challengeId, 'login', null);
  const fail = new ApiError(401, ErrorCode.InvalidCredentials, "That passkey isn't registered on this server. Sign in with your password instead.");
  if (!passkey) throw fail;
  const result = await verifyAuthenticationResponse({
    response: response as AuthenticationResponseJSON,
    expectedChallenge,
    expectedOrigin: config.origin,
    expectedRPID: config.rpId,
    credential: { id: passkey.credential_id, publicKey: new Uint8Array(passkey.public_key), counter: passkey.sign_count, transports: transports(passkey) },
    requireUserVerification: true,
  }).catch(() => ({ verified: false as const }));
  if (!result.verified) throw fail;
  return { passkey, newCounter: result.authenticationInfo.newCounter };
}

function transports(p: PasskeyRow): string[] | undefined {
  return p.transports ? (JSON.parse(p.transports) as string[]) : undefined;
}
