# Architecture

A map of how Stickeez fits together, for contributors. The reasoning behind each choice is in
[the implementation plan](IMPLEMENTATION_PLAN.md) and the [decision records](adr/). The
byte-level crypto is in [security/crypto.md](security/crypto.md).

## The three parts

```
 ┌──────────────────────────── Mac ─────────────────────────────┐
 │  Stickies.app ◄──── Accessibility (text, while it runs) ─┐   │
 │      │ saves                                             │   │
 │      ▼                                                   │   │
 │  ~/Library/Containers/com.apple.Stickies/…  ─FSEvents─►  Stickeez (Swift, LaunchAgent)
 │      ▲                                                   │  · StickiesBridge: read, diff, write
 │      └──── file writes (only while Stickies is closed) ──┘  · Automerge docs (plaintext, local)
 │                                                             · encrypted sync client
 │                                                             · keys in the login Keychain
 └───────────────────────────────────────────────────────────┬──┘
                                                             │ WSS: encrypted blobs only
                                          ┌──────────────────▼──────────────────┐
                                          │  stickeez-server (Node, Docker)     │
                                          │  · accounts, invites, quotas, admin │
                                          │  · passwords, passkeys, sessions,   │
                                          │    phone pairing relay              │
                                          │  · per-user append-only blob log    │
                                          │  · serves the phone app             │
                                          │  · SQLite or Postgres               │
                                          └──────────────────▲──────────────────┘
                                                             │ same origin: HTTPS + WSS
                                          ┌──────────────────┴──────────────────┐
                                          │  Phone app (PWA on the Home Screen) │
                                          │  · pager, grid, ProseMirror editor  │
                                          │  · Automerge docs in IndexedDB      │
                                          │  · non-extractable WebCrypto keys   │
                                          └─────────────────────────────────────┘
```

### Mac app (`apps/mac`, `packages/StickiesBridge`, `packages/StickeezCrypto`)

One Swift binary with two modes. With no arguments it's the menu-bar app; with a command
(`status`, `doctor`, `dry-run`, …) it's a headless CLI. A LaunchAgent keeps it running across
logins, crashes and sleep.

- **`StickiesBridge`** talks to Stickies:
  - `Reader`: reads each note's RTFD bundle and Stickies' window state.
  - `NoteMapper`: turns RTF into text plus marks and back again.
  - `Watcher`: FSEvents on the Stickies folder.
  - `Writer`: patches a note's file, only while Stickies is closed.
  - `AXWriter`: types text into an open Stickies window through Accessibility.
  - `Patch` and `LineDiff`: minimal edits.
- **`StickeezCore`** is the sync engine:
  - `SyncEngine`: keeps one Automerge doc per note, plus an index doc for order, colors and
    window state. It merges Stickies snapshots in with a three-way merge against the last version
    it saw ([ADR 0003](adr/0003-bridge-merge.md)).
  - `SyncClient`: the WebSocket protocol.
  - `WriteBack`: carries edits from other devices into Stickies ([ADR 0002](adr/0002-writing-into-stickies.md)).
  - `Agent`: runs the loop and publishes `status.json`.
- **`StickeezCrypto`**: the crypto spec in CryptoKit.

Local state lives in `~/Library/Application Support/stickeez/`:
- `state.json` and `docs/*.automerge`: the sync state and one Automerge doc per note;
- `status.json`: what the CLI's `status` command reads;
- `logs/writes.log`: note IDs and outcomes, never text;
- `backups/`.

Secrets live in the login Keychain.

### Server (`server/`, `packages/shared`)

Fastify on Node 24. The server never decrypts anything. It stores and relays opaque blobs.

- `auth/`:
  - passwords: Argon2id, with a common-password list;
  - passkeys: WebAuthn;
  - access tokens and refresh tokens.
- `http/`: the REST API (accounts, devices, passkeys, key envelopes, pairing, admin) and the
  security headers (a strict CSP, Origin checks).
- `sync/`: the WebSocket hub. Each user has an append-only log, and every blob gets the next
  sequence number. Clients pull from a cursor, push new blobs, and get other devices' blobs live.
- `db/`: SQLite (default) or Postgres (when `DATABASE_URL` is set), with migrations for both.
- `cli.ts`: admin commands (`user`, `quota`, `backup`, `doctor`, …).

`packages/shared` holds the protocol schemas (zod) and API types used by both the server and the
phone app.

### Phone app (`web/`, `packages/crypto`)

Vite and React, served by the server from the same origin.

- `lib/sync.ts`: the phone's side of the protocol. It mirrors the Mac's cursor rules, keeps an
  outbox for offline edits and stores everything in IndexedDB.
- `lib/editor.ts`: a ProseMirror schema with one paragraph per line, and the mapping between
  ProseMirror and an Automerge doc's text and marks.
- `ui/`: onboarding (pairing, sign-in, passkeys), the pager, the grid, the editor, settings and
  pull to sync.
- `packages/crypto`: the crypto spec in WebCrypto. Keys are non-extractable.

## How a change travels

**Mac → phone**

1. You type in Stickies, and Stickies saves the note's `TXT.rtf`.
2. FSEvents wakes the agent. `Reader` parses the file, and `SyncEngine` diffs it against the last
   snapshot and applies the difference to the note's Automerge doc.
3. The new Automerge change is encrypted with the note's key and queued in the outbox.
4. `SyncClient` pushes the blob. The server appends it to your log and sends it to your other
   connected devices.
5. The phone decrypts the blob, loads the change into its copy of the doc and re-renders. An open
   editor replaces only the part that changed, so the cursor stays put.

**Phone → Mac**

1. You type on the phone. The editor applies the change to the Automerge doc, at the version the
   editor was showing, so it merges with anything that arrived meanwhile.
2. The change is saved to IndexedDB at once, then encrypted and pushed shortly after.
3. On the Mac, the engine applies it and plans a write. If Stickies is closed, the note's file is
   patched. If it's open and Accessibility is on, the text is typed into the note's window, unless
   you're typing in that note or it has unsaved changes. Formatting waits until Stickies is closed,
   or until a few minutes after the last keyboard or mouse use, when the agent quits Stickies,
   writes the change and reopens Stickies.
4. Stickies' next save comes back through the bridge as "no change", which confirms the write.

**Offline and conflicts.** Each side keeps working offline. On reconnect, a client pulls everything
after its cursor and pushes its outbox. Automerge merges concurrent edits character by character.
For the Mac, the engine forks the doc at the version it last wrote to or read from Stickies. That
makes "Stickies was edited while the agent was off" a normal three-way merge
([ADR 0003](adr/0003-bridge-merge.md)).

## Keys, in one paragraph

Each account has a random 32-byte **account key**. Each note's key and the index doc's ID are
derived from it with HKDF. Devices hold the account key wrapped to their own device key: in the
Keychain on the Mac, and as a non-extractable WebCrypto key on the phone. A new phone gets it by
**pairing**, a short-code key exchange relayed by the server, which can't read it. The **recovery
key**, if you saved it, wraps a copy that is stored on the server, for when every device is lost.
Details are in [security/crypto.md](security/crypto.md).

## Repository layout

```
apps/mac/                  Mac app (SwiftPM): menu bar, CLI mode, sync engine
packages/StickiesBridge/   Swift: reading and writing Stickies
packages/StickeezCrypto/   Swift: the crypto spec (CryptoKit)
packages/crypto/           TypeScript: the crypto spec (WebCrypto)
packages/shared/           TypeScript: protocol schemas and API types
server/                    Fastify server, admin CLI, migrations
web/                       The phone app (Vite + React + ProseMirror)
e2e/                       End-to-end tests: real server, real agent, headless Chromium
fixtures/crypto/           Cross-language crypto test vectors
scripts/mac/               preflight, install, update, uninstall, build, signing identity
deploy/                    Docker Compose + Caddy
spikes/                    Phase 0 experiments behind the ADRs (not built or shipped)
docs/                      Plan, ADRs, security, setup guides, style guide
```

## Where to start reading

- **Sync protocol:** `packages/shared/src/protocol.ts`, then `server/src/sync/hub.ts`, then
  `web/src/lib/sync.ts`.
- **Stickies bridge:** `packages/StickiesBridge/Sources/StickiesBridge/Reader.swift` and
  `NoteMapper.swift`, then `apps/mac/Sources/StickeezCore/SyncEngine.swift`.
- **Writing into Stickies:** `apps/mac/Sources/StickeezCore/WriteBack.swift` and
  [ADR 0002](adr/0002-writing-into-stickies.md).
- **Crypto:** [security/crypto.md](security/crypto.md), then `packages/crypto/src/v1.ts` and
  `packages/StickeezCrypto`.
