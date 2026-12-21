# ADR 0004: CryptoKit ↔ WebCrypto interop, and the Secure Enclave

- **Status:** Accepted (Phase 0, spike 4)
- **Date:** 2026-12-20
- **Spike code:** `spikes/crypto/` (`gen-vectors.mjs` for WebCrypto, `CryptoProbe` for CryptoKit)
- **Vectors:** `fixtures/crypto/webcrypto-primitives.json`
- **Tested with:** Node 24.24 WebCrypto (the same Web Crypto API as iOS Safari), CryptoKit on
  macOS 26.6.2, Command Line Tools 26.6

## Context

The Mac agent encrypts with CryptoKit and the PWA with WebCrypto (§8.3), with no third-party
crypto library on either side. Each must produce byte-identical results, or blobs written by one
can't be read by the other.

## Findings

WebCrypto generated vectors that CryptoKit reproduced exactly. CryptoKit then generated fresh
random vectors that WebCrypto checked.

| Primitive | WebCrypto → CryptoKit | CryptoKit → WebCrypto | Notes |
|---|---|---|---|
| HKDF-SHA256 (empty salt, empty info, 16/32/42-byte outputs) | ✅ | ✅ | |
| AES-256-GCM seal and open, with and without AAD, 0–1000 bytes | ✅ | ✅ | WebCrypto's output is `ciphertext ‖ 16-byte tag`; CryptoKit's `SealedBox` splits them. Rebuild with `SealedBox(nonce:ciphertext:tag:)`. |
| AES-GCM rejects wrong AAD and flipped bits | ✅ | ✅ | |
| HMAC-SHA256 | ✅ | ✅ | |
| P-256 ECDH shared secret | ✅ | ✅ | Both return the 32-byte x-coordinate. Public keys are exchanged as uncompressed X9.63 (65 bytes: WebCrypto `raw` = CryptoKit `x963Representation`). Private keys import from raw `d` and from PKCS#8. |

**Secure Enclave:** `SecureEnclave.isAvailable` is true for a Command-Line-Tools build. A
`SecureEnclave.P256.KeyAgreement.PrivateKey` agrees with a software key, and restores from its
284-byte opaque `dataRepresentation`. That blob only works on this Mac's Secure Enclave, so
storing it in the Keychain is safe, and no entitlement or Apple-issued signing is needed.

## Decision

1. Both clients use only these primitives, natively: CryptoKit on the Mac, WebCrypto in the PWA.
   The byte-level constructions are specified in `docs/security/crypto.md`.
2. `fixtures/crypto/` holds the cross-language vectors. Both test suites must reproduce them:
   `packages/crypto` (TS) and `packages/StickeezCrypto` (Swift).
3. **The Mac's device key-agreement key goes in the Secure Enclave.** The Keychain stores only its
   `dataRepresentation`. If the Secure Enclave is unavailable (e.g. in a VM), fall back to a
   software P-256 key in the Keychain. Either way, the public key is a normal P-256 key to the
   other side.
