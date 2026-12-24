# Security

Stickeez exists to keep private notes private, so security reports are taken seriously and
handled first.

## Reporting a vulnerability

**Please don't open a public issue.** Report it privately through GitHub: on the repository's
**Security** tab, choose **Report a vulnerability**. Only the maintainers see the report.

Include what you found, how to reproduce it, and what an attacker could do with it. If you have a
fix in mind, describe it in the report rather than opening a pull request.

What to expect:

- an acknowledgment within 7 days;
- an assessment, and a plan or questions, within 14 days;
- a fix as quickly as the severity calls for, with credit in the release notes if you'd like it.

Please give us a reasonable time to fix the problem before disclosing it, and don't access other
people's data or disrupt servers you don't run while investigating.

## Supported versions

Stickeez is in early development, before v1.0. Only the latest commit on `main` gets fixes. Once
releases start, the latest release will be supported.

## Scope

In scope:

- the cryptography: [the spec](docs/security/crypto.md) and both implementations
  (`packages/crypto`, `packages/StickeezCrypto`);
- pairing, sign-in, passkeys, sessions and recovery;
- the server (`server/`): auth, authorization between users, the sync protocol, the admin CLI;
- the phone app (`web/`): XSS, CSP bypasses, key handling, anything that could leak note content;
- the Mac app (`apps/mac`, `packages/StickiesBridge`): anything that could leak notes or secrets,
  corrupt Stickies data, or run code it shouldn't;
- the install and update scripts (`scripts/mac/`).

Out of scope:

- attacks that need the person's unlocked Mac or phone;
- a malicious server operator serving modified phone-app code (a known limitation, below);
- metadata the server sees by design (listed below);
- denial of service against a server by its own users, beyond the existing rate limits and quotas;
- vulnerabilities in dependencies with no path to exploit them in Stickeez (please report those
  upstream).

## Security model

### What's protected

Notes are encrypted on each device before they're sent, with AES-256-GCM. The keys come from a
random 32-byte account key that only devices hold. The server stores and relays ciphertext. It
never has a key that decrypts notes.

| Adversary | Protected? |
| --- | --- |
| Someone watching the network | Yes. TLS, with end-to-end encryption underneath. |
| Someone with a copy of the server's database or backups | Yes. Ciphertext only. Passwords are Argon2id hashes. |
| A curious server operator, reading data at rest or in transit | Yes, for the Mac app. For the phone app, only as long as the operator serves honest code (see below). |
| A server operator serving modified phone-app code | **No.** A web app can't fully defend against its own server. |
| Other users on the same server | Yes. Each user is isolated by authorization and has their own keys. |
| A lost or stolen phone | Partly. Data on it is protected by iOS's device encryption and passcode. Removing it from another device and rotating keys are planned. |
| XSS in the phone app | Hardened: a strict Content Security Policy, and non-extractable WebCrypto keys, so script can't copy them out. Script running in the app could still use them while it runs. |
| A tampered source checkout | Partly. Dependencies are pinned by lockfiles. Signed release tags, checked by `update.sh`, are planned. |
| An AI assistant helping with setup | By design, secrets go in only through the apps' own windows. Scripts and `--json` output never print them, and [the setup guide](docs/setup/LLM_SETUP.md) forbids asking for them. |

### What the server can see

Usernames; how many notes, devices and changes each user has; the padded size and timing of
each change; device kinds and names; IP addresses and user agents. It can't see note text,
titles, colors or order.

### The phone app caveat

The server serves the phone app's code. An operator who wants to read your notes could serve a
version that sends them elsewhere. Only use the phone app with a server you run, or one whose
operator you trust with your notes. The Mac app is built from source you can read, so it doesn't
have this problem. A planned check in the Mac app will compare the server's phone app against the
official release.

### Recovery

If you lose every device and didn't save your recovery key, your notes can't be decrypted by
anyone, including your server admin. That's the trade-off of end-to-end encryption.

## Status of the crypto

[The crypto spec](docs/security/crypto.md) is a draft. It hasn't had an outside review yet, which
is a requirement for v1.0. Reviews are very welcome: open an issue for questions about the
design, and use private reporting for anything exploitable.
