// Passkeys with the PRF extension (plan §8.2, §8.3), called directly rather than through a library
// so the PRF output provably never leaves this device: responses sent to the server carry an empty
// `clientExtensionResults`.
import { b64u, fromB64u, prfSalt } from '@stickeez/crypto';

type CreationOptionsJSON = {
  challenge: string;
  rp: PublicKeyCredentialRpEntity;
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: PublicKeyCredentialParameters[];
  timeout?: number;
  excludeCredentials?: { id: string; type: 'public-key'; transports?: AuthenticatorTransport[] }[];
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  attestation?: AttestationConveyancePreference;
};
type RequestOptionsJSON = { challenge: string; rpId?: string; timeout?: number; userVerification?: UserVerificationRequirement };

const buf = (b: Uint8Array) => b as Uint8Array<ArrayBuffer>;

export function supported(): boolean {
  return typeof window.PublicKeyCredential === 'function';
}

function prfResult(cred: PublicKeyCredential): Uint8Array | undefined {
  const first = (cred.getClientExtensionResults() as { prf?: { results?: { first?: BufferSource } } }).prf?.results?.first;
  if (!first) return undefined;
  return first instanceof ArrayBuffer ? new Uint8Array(first) : new Uint8Array((first as ArrayBufferView).buffer.slice(0));
}

export type Created = { response: Record<string, unknown>; credentialId: string; prf?: Uint8Array; prfEnabled: boolean };

/** The platform already holds a passkey for this account (the server lists them as excluded). */
export class PasskeyExists extends Error {
  constructor() {
    super('This phone already has a passkey for this account.');
  }
}

export async function create(options: CreationOptionsJSON): Promise<Created> {
  const cred = (await navigator.credentials.create({
    publicKey: {
      ...options,
      challenge: buf(fromB64u(options.challenge)),
      user: { ...options.user, id: buf(fromB64u(options.user.id)) },
      excludeCredentials: options.excludeCredentials?.map((c) => ({ ...c, id: buf(fromB64u(c.id)) })) ?? [],
      extensions: { prf: { eval: { first: buf(await prfSalt()) } } } as AuthenticationExtensionsClientInputs,
    },
  }).catch((err: unknown) => {
    // An excluded credential matched, e.g. one made before reinstalling, synced by iCloud Keychain.
    if (err instanceof DOMException && err.name === 'InvalidStateError') throw new PasskeyExists();
    throw err;
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error('No passkey was created. Try again.');
  const r = cred.response as AuthenticatorAttestationResponse;
  const prf = prfResult(cred);
  const enabled = (cred.getClientExtensionResults() as { prf?: { enabled?: boolean } }).prf?.enabled === true;
  return {
    credentialId: cred.id,
    prfEnabled: enabled || !!prf,
    ...(prf ? { prf } : {}),
    response: {
      id: cred.id,
      rawId: b64u(new Uint8Array(cred.rawId)),
      type: cred.type,
      authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64u(new Uint8Array(r.clientDataJSON)),
        attestationObject: b64u(new Uint8Array(r.attestationObject)),
        transports: r.getTransports?.() ?? [],
      },
    },
  };
}

export type Asserted = { response: Record<string, unknown>; credentialId: string; prf?: Uint8Array };

/** Signs in with any passkey for this site, asking for the PRF output too. */
export async function get(options: RequestOptionsJSON, credentialId?: string): Promise<Asserted> {
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: buf(fromB64u(options.challenge)),
      ...(options.rpId ? { rpId: options.rpId } : {}),
      ...(options.timeout ? { timeout: options.timeout } : {}),
      userVerification: options.userVerification ?? 'required',
      ...(credentialId ? { allowCredentials: [{ id: buf(fromB64u(credentialId)), type: 'public-key' as const }] } : {}),
      extensions: { prf: { eval: { first: buf(await prfSalt()) } } } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error('No passkey was chosen. Try again.');
  const r = cred.response as AuthenticatorAssertionResponse;
  const prf = prfResult(cred);
  return {
    credentialId: cred.id,
    ...(prf ? { prf } : {}),
    response: {
      id: cred.id,
      rawId: b64u(new Uint8Array(cred.rawId)),
      type: cred.type,
      authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64u(new Uint8Array(r.clientDataJSON)),
        authenticatorData: b64u(new Uint8Array(r.authenticatorData)),
        signature: b64u(new Uint8Array(r.signature)),
        ...(r.userHandle ? { userHandle: b64u(new Uint8Array(r.userHandle)) } : {}),
      },
    },
  };
}

/** A user cancelling the system sheet isn't an error worth showing. */
export function cancelled(err: unknown): boolean {
  return err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'AbortError');
}
