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
| 8 | Does reading the Stickies container need a permission? | **Yes, a one-time consent, and it survives rebuilds.** The clean build (v5) **blocked inside `open()` for about 9 minutes** on the "SigningProbe would like to access data from other apps" prompt. The user clicked Allow, but that in-flight read still failed (`EPERM`, `NSFileReadUnknownError` 256). The next launch of the same build read fine, and **so did a rebuild (v6, new cdhash)**. An ad-hoc build with the same bundle ID could also read, so this consent seems to be remembered by bundle ID rather than strictly by signature. v1–v4 read with no prompt at all, which is still unexplained (a cached decision?). |
| 9 | Does the Automerge binary target work in a hardened-runtime, self-signed app? | **Yes.** It is linked statically, with no library-validation problems. |
| 10 | Can it be built with Command Line Tools only? | **Yes.** Command Line Tools 26.6 (Swift 6.3.3) built, linked `automerge-swift` and signed the probe, with no Xcode needed. The first failures (with both 16.4 and 26.6) had one root cause: **two orphaned `PackageDescription.swiftmodule/*.private.swiftinterface` files from Swift 5.10 (Feb 2024)** that no installed package owned. The compiler preferred them over the current interface, so every manifest failed to link. A clean copy of `ManifestAPI` linked fine, which confirmed it. Fixed by moving the files aside (needs `sudo`). Upgrading the Command Line Tools doesn't remove files the package doesn't own. |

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
4. **Permissions:**
   - **Stickies data:** during onboarding, the agent **deliberately triggers** the "access data
     from other apps" prompt, by reading on a background thread, while its window says *"Click
     Allow on the next dialog"*. The grant survives rebuilds. If the user clicks Don't Allow, the
     prompt doesn't come back, so the fallback is to grant **Full Disk Access** in System
     Settings (guided).
   - **The agent must never touch the Stickies container on the main thread or the sync path
     until access is confirmed.** `PermissionDoctor` does the test read on a background thread
     with a timeout of a few seconds, because a pending consent blocks `open()` for minutes, and
     a read during that window fails even if the user clicks Allow. After a grant, retry the read.
   - Accessibility is detected with `AXIsProcessTrusted()`.
5. **Toolchain:**
   - Command Line Tools are enough; full Xcode is not required.
   - `preflight.sh` doesn't trust version numbers. It **builds a tiny SwiftPM package** as a
     toolchain sanity check.
   - If that fails, it checks for files in `usr/lib/swift/pm/ManifestAPI` that no installed
     package owns (`pkgutil --file-info`), and prints the exact `sudo mv` command for the human
     to run **in their own Terminal**. An AI assistant's shell can't answer a `sudo` password
     prompt.

### Rejected alternatives

- **Free Apple ID "Personal Team" signing:** it gives a Team ID, so the Keychain would be stable,
  but it needs full Xcode and a person signing into their Apple ID in Xcode. Keep it as a
  documented fallback only.
- **Secrets in a `0600` file:** any process running as the user could read the account key.

## Follow-ups

- Implement and test the handoff (export by the old build → import by the new build) in Phase 2.
- Re-check finding 8 on a fresh macOS user account, to explain why v1–v4 weren't prompted and
  to confirm the Don't Allow → Full Disk Access fallback.
- Clean up: remove `SigningProbe` from System Settings → Accessibility.
