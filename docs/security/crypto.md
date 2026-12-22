# Stickeez cryptography, v1

This is the byte-level specification that the Mac agent (`packages/StickeezCrypto`, CryptoKit)
and the PWA (`packages/crypto`, WebCrypto) both implement. The cross-language vectors in
`fixtures/crypto/` are generated from it, and both test suites must reproduce them exactly.
The design rationale is in `IMPLEMENTATION_PLAN.md` §8. The interop findings are in ADR 0004.

**Status:** draft for review. It must be reviewed by someone outside the project before v1
(plan §14).

## 1. Notation and primitives

| Symbol | Meaning |
|---|---|
| `‖` | byte concatenation |
| `utf8(s)` | UTF-8 bytes of a string |
| `u32(n)` | 4-byte big-endian unsigned integer |
| `lp(x)` | `u32(len(x)) ‖ x`: length-prefixed bytes (strings are `lp(utf8(s))`) |
| `HKDF(ikm, salt, info, L)` | HKDF-SHA256 (RFC 5869), output length `L` bytes |
| `HMAC(k, m)` | HMAC-SHA256 |
| `Seal(k, n, aad, p)` | AES-256-GCM, 96-bit nonce `n`, 128-bit tag; returns `ciphertext ‖ tag` |
| `ECDH(priv, pub)` | P-256 ECDH, returns the 32-byte x-coordinate of the shared point |
| `rand(n)` | `n` bytes from the platform CSPRNG |
| `b64u(x)` | canonical unpadded base64url |

- **Public keys** are uncompressed X9.63 P-256 points (65 bytes, starting `0x04`).
- **IDs** (`userId`, `deviceId`, `docId`) are the server's 22-character base64url strings and are
  always used as `utf8(id)`.
- Every derivation and every AAD starts with a distinct ASCII label beginning with `stickeez/v1/`.
  No two constructions share a label.

## 2. Keys

### 2.1 Account key (AK)

`AK = rand(32)`, one per **epoch** (1, 2, …; a new epoch starts at each rotation, §8.5).

### 2.2 Doc keys

```
docKey = HKDF(AK, salt = utf8(userId), info = utf8("stickeez/v1/doc-key/" + docId), 32)
```

### 2.3 Index doc ID

```
indexDocId = b64u(HKDF(AK, salt = utf8(userId), info = utf8("stickeez/v1/index-id"), 16))
```

That is 16 bytes, so 22 base64url characters, a valid server ID. Every device with the AK finds
the same index. It changes with the epoch; rotation re-uploads the index under the new ID.

### 2.4 Recovery key (RK)

`RK = rand(32)`. It is shown to the user as **Crockford base32** (alphabet
`0123456789ABCDEFGHJKMNPQRSTVWXYZ`), 52 characters (the last character carries 1 bit of data and
4 zero bits), in groups of 4 separated by `-`. On input:
- the case is folded;
- `-` and whitespace are ignored;
- `O` is read as `0`, and `I` and `L` as `1`.

### 2.5 Device key-agreement keys

Every device has a P-256 key pair:
- **Mac:** in the Secure Enclave, or a software key as a fallback (ADR 0004).
- **PWA:** a non-extractable WebCrypto key.

The public key is registered with the server (`agreementPub`) and recorded in the encrypted
index doc (§6.1 of the plan).

## 3. Blob encryption (sync log)

Inputs: `userId`, `docId`, `epoch`, `kind` (`"changes"` or `"snapshot"`), and the plaintext `P`
(Automerge change bytes or a saved document).

**Padding:**
```
size   = len(P) + 4
padded = size ≤ 65536 ? max(256, nextPowerOfTwo(size)) : roundUp(size, 65536)
Pp     = u32(len(P)) ‖ P ‖ zeros(padded − size)
```

**AAD:**
```
aad = utf8("stickeez/v1/blob") ‖ lp(userId) ‖ lp(docId) ‖ u32(epoch) ‖ lp(kind)
```

**Envelope:**
```
nonce = rand(12)
blob  = 0x01 ‖ u32(epoch) ‖ nonce ‖ Seal(docKey, nonce, aad, Pp)
```

The wire `ciphertext` is `b64u(blob)`.

**Decryption:**
1. The version byte must be `0x01`, and the envelope's epoch must equal the message's `epoch`.
2. Derive `docKey` for that epoch and open the ciphertext. Reject on failure.
3. Read `len`, which must satisfy `len ≤ len(Pp) − 4`, and check that the padding is all zeros.

With random 96-bit nonces, each doc key may encrypt at most 2³² blobs. Doc keys are per doc and
per epoch, so in practice that limit is never reached.

## 4. Key envelopes (stored on the server, §8.3)

All envelopes wrap `AK` (32 bytes) for one epoch. Each has its own key-encryption key (KEK) and
binds its context through the AAD:

```
envAad(kind, owner) = utf8("stickeez/v1/envelope") ‖ lp(userId) ‖ lp(kind) ‖ lp(owner) ‖ u32(epoch)
```

`owner` is:
- `""` for `recovery`;
- the `deviceId` for `device`;
- the base64url `credentialId` for `passkey_prf`.

### 4.1 Recovery

```
KEK      = HKDF(RK, salt = utf8(userId), info = utf8("stickeez/v1/recovery-kek"), 32)
nonce    = rand(12)
envelope = 0x01 ‖ nonce ‖ Seal(KEK, nonce, envAad("recovery", ""), AK)
```

### 4.2 Device (used for key rotation)

The sender uses an ephemeral key pair `(e, E)`; the recipient's public key is `D`:

```
Z        = ECDH(e, D)
KEK      = HKDF(Z, salt = utf8(userId), info = utf8("stickeez/v1/device-kek") ‖ E ‖ D, 32)
nonce    = rand(12)
envelope = 0x01 ‖ E ‖ nonce ‖ Seal(KEK, nonce, envAad("device", deviceId), AK)
```

### 4.3 Passkey PRF

```
prfSalt  = SHA-256(utf8("stickeez/v1/prf-salt"))           // WebAuthn prf.eval.first
KEK      = HKDF(prfOutput, salt = utf8(userId), info = utf8("stickeez/v1/prf-kek"), 32)
nonce    = rand(12)
envelope = 0x01 ‖ nonce ‖ Seal(KEK, nonce, envAad("passkey_prf", credentialId), AK)
```

The server stores `b64u(envelope)` and can't open any of them.

## 5. Pairing (Phase 3; plan §8.4)

The pairing secret `S` is either:
- **QR:** 32 random bytes, sent with the `pairingId`. The QR code holds the text
  `stickeez-pair:1:` ‖ `pairingId` ‖ `:` ‖ `b64u(S)`.
- **Typed code:** 16 Crockford base32 characters, in groups of 4. That's 80 bits: the first 20
  are a lookup ID sent to the server, and the remaining 60 bits form `S` (as 8 bytes, with the top
  4 bits zero). The phone asks the server which `pairingId` the lookup ID belongs to; a wrong
  answer only makes the tags below fail.

```
K_S      = HKDF(S, salt = "", info = utf8("stickeez/v1/pairing-mac"), 32)
joinTag  = HMAC(K_S, utf8("stickeez/v1/pairing-join") ‖ lp(pairingId) ‖ P)      // P = phone's public key
```

The Mac verifies `joinTag`, then, with an ephemeral key pair `(e, E)`:

```
Z           = ECDH(e, P)
KEK         = HKDF(Z, salt = S, info = utf8("stickeez/v1/pairing-kek") ‖ E ‖ P, 32)
payload     = u32(epoch) ‖ lp(userId) ‖ AK
nonce       = rand(12)
envelope    = 0x01 ‖ nonce ‖ Seal(KEK, nonce, utf8("stickeez/v1/pairing") ‖ lp(pairingId), payload)
approveTag  = HMAC(K_S, utf8("stickeez/v1/pairing-approve") ‖ lp(pairingId) ‖ E ‖ envelope)
```

The phone verifies `approveTag` before using `E`, derives `KEK`, and opens the envelope. The
server never learns `S`, so it can't substitute `P` or `E`.

**Guessing the typed code.** `joinTag` lets whoever relays it test guesses of a typed code's 60-bit
`S` offline. That is affordable only with a lot of time, so the **Mac** enforces the limits itself
and never takes them from the server: the pairing ends 10 minutes after it starts (or earlier, if
the server says so), after 5 wrong codes, and the Mac approves nothing after that. A QR pairing's
256-bit `S` isn't guessable. Removing the offline test altogether would take a PAKE.

## 6. What is deliberately not protected

- **Metadata:** the server sees blob sizes (after padding), timing, doc IDs, counts and device
  kinds (plan §8.1).
- **Integrity of the log as a whole:** the server can withhold or reorder blobs. Automerge
  converges regardless of order, and withholding shows up as missing changes, not as forged
  content. Detecting withholding is out of scope for v1.
- **Freshness of envelopes:** a server could serve an old recovery envelope. It still decrypts
  only to the AK of the epoch it names, which the server can't change.
