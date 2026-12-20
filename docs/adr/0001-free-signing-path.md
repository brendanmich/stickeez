# ADR 0001: Free signing path for the Mac agent

- **Status:** Accepted (Phase 0, spike 7)
- **Date:** 2026-12-20
- **Spike code:** `spikes/signing/`
- **Tested on:** macOS 26.6.2 (25G83), Apple Silicon, Xcode 27.3, Swift 6.4.4

## Context

stickeez has no paid Apple Developer ID. Each user builds the Mac agent from source and signs it
with a self-signed certificate (see `IMPLEMENTATION_PLAN.md` §10.1). The agent depends on macOS
permissions (TCC) and on the Keychain. We needed to know which of these survive a rebuild, and
which setup steps need a person.

## Method

`SigningProbe` is a minimal SwiftPM app that links `automerge-swift` 0.7.x. Each build has a new
build stamp, so every rebuild gets a different code hash (cdhash). The app is signed with an
explicit designated requirement:

```
designated => identifier "org.stickeez.spike.signingprobe" and certificate leaf = H"<sha1>"
```

The app is launched through LaunchServices (`open -W -n`), so TCC treats it as its own
responsible process rather than the terminal. It reports `AXIsProcessTrusted()`, whether it can
list the Stickies container (count only), Keychain read/write status with UI disabled, and an
Automerge round-trip.

## Findings

| # | Question | Result |
|---|---|---|
| 1 | Can a script create a code-signing identity with no human involved? | **Yes.** LibreSSL `/usr/bin/openssl` creates the certificate (EKU `codeSigning`), which is exported to PKCS#12 and imported with `security import -T /usr/bin/codesign`. `set-key-partition-list` uses the password of a keychain we created ourselves. No prompts. (The PKCS#12 written by Homebrew OpenSSL 4 and PEM imports with `-f openssl` were both rejected.) |
| 2 | Does `codesign` need the certificate to be trusted? | **No.** It signs with an identity that `find-identity` reports as `CSSMERR_TP_NOT_TRUSTED`, so no trust settings and no admin password are needed. **But** the identity's keychain must be on the user's keychain **search list**; `codesign --keychain <path>` alone returned "no identity found". |
| 3 | Is the designated requirement stable across rebuilds? | **Yes.** It is identical on every build, while the cdhash changes. `codesign --verify --strict` passes. |
| 4 | Does Accessibility permission survive a rebuild? | **Yes.** Granted once to v2; v3 and v4, with new cdhashes, still reported `axTrusted = true`. |
| 5 | Is stale permission detectable? | **Yes.** An ad-hoc build with the same bundle ID got `axTrusted = false` while System Settings still showed the switch on. The self-signed build was still trusted afterwards, so the ad-hoc run didn't disturb the grant. `AXIsProcessTrusted()` is a reliable signal for `PermissionDoctor`. |
| 6 | Do Keychain items survive a rebuild? | **No.** v1 wrote and read an item in the login keychain silently. v2 (same designated requirement, new cdhash) got **`errSecAuthFailed` (-25293)** with UI disabled. With no Apple-issued Team ID, the item's partition is bound to the build that created it. |
| 7 | Does `kSecUseKeychain` target a custom keychain? | **No** (with `SecItemAdd` on macOS 26): the item went to the login keychain. Don't rely on it. |
| 8 | Does reading the Stickies container need Full Disk Access? | **Apparently not.** The terminal has no FDA (it can't read `~/Library/Safari` or the Notes container), yet it and the probe app both listed the Stickies container with no prompt. Re-check on a fresh user account before removing the permission step from setup. |
| 9 | Does the Automerge binary target work in a hardened-runtime, self-signed app? | **Yes.** It is linked statically, with no library-validation problems. |
| 10 | Can it be built with Command Line Tools only? | **Not tested.** The installed Command Line Tools (16.4, Swift 6.1.2) can't build even an empty package on macOS 26 (PackageDescription link error), while Xcode 27.3 builds fine. Re-test with Command Line Tools that match the OS. |

## Decision

1. **Signing identity:** keep it in a dedicated keychain,
   `~/Library/Keychains/stickeez-signing.keychain-db`, with a random password stored as a login
   keychain item that is readable by `/usr/bin/security`. The dedicated keychain stays on the
   user's search list. No trust settings. **No human step.**
2. **Signing:** use an explicit designated requirement (identifier + certificate leaf hash). TCC
   grants survive updates.
3. **Keychain secrets (refresh token, account key, device key): secret handoff on update.**
   Before replacing the app, `update.sh` runs the *installed* build in `--handoff-export` mode and
   pipes the output straight into the *new* build's `--handoff-import` (process to process, never
   through a terminal or file). The new build re-creates the items under its own partition, and
   the old items are deleted.
   - If the handoff is skipped (a manual rebuild) or fails, the agent detects
     `errSecAuthFailed`, deletes the unreadable items and asks the user to sign in again. It then
     recovers the account key by pairing from the phone (any active device can approve a new
     device) or with the recovery key. No data is lost, because the notes are on the server and
     in Stickies.
4. **Permissions:** `PermissionDoctor` uses `AXIsProcessTrusted()` plus a real directory read.
   Setup asks for Full Disk Access only if the read actually fails, pending a re-check of
   finding 8.
5. **Toolchain:** `preflight.sh` checks that the Command Line Tools version matches the macOS
   major version. If they're stale, it asks the human to update them (`softwareupdate`) or to use
   Xcode. The Command Line Tools-only question stays open (finding 10).

### Rejected alternatives

- **Free Apple ID "Personal Team" signing:** it gives a Team ID, so the Keychain would be stable,
  but it needs full Xcode and a person signing into their Apple ID in Xcode. Keep it as a
  documented fallback only.
- **Secrets in a `0600` file:** any process running as the user could read the account key.

## Follow-ups

- Implement and test the handoff (export by the old build → import by the new build) in Phase 2.
- Re-check finding 8 on a fresh macOS user account, and finding 10 with current Command Line
  Tools.
- Clean up: remove `SigningProbe` from System Settings → Accessibility.
