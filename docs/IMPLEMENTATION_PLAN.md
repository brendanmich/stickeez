# Stickeez — Implementation Plan

Two-way, near-real-time, **end-to-end encrypted** sync between the macOS **Stickies** app and your
iPhone, through a server you (or someone you trust) host. One server can host **multiple users**.
On the phone, Stickeez is a **Progressive Web App (PWA)** that the server serves and you add to
your Home Screen, so no App Store review is involved. The Mac agent is **built from source on each
user's own Mac**, so no paid Apple account is needed. Setup is designed to be carried out by the
user's own AI coding assistant, following a dedicated guide written for LLMs. Open source
(Apache-2.0).

---

## 1. Goals and non-goals

**Goals**

- Edit a sticky on the Mac and see it on the iPhone within about a second, and the reverse.
- On the phone, swipe between the active stickies (one per page, in its Stickies color) and edit
  each one.
- Create, delete and recolor notes from either side.
- Work offline on either device and merge cleanly on reconnect, without losing edits.
- **The Mac agent always runs.** It starts at login, restarts after a crash and reconnects after
  sleep. If it was quit or the Mac was off, everything catches up the next time it starts, in both
  directions.
- **Multiple users from day one.** Each user's data is isolated, and the operator manages accounts
  through invites.
- **End-to-end encryption.** The server stores and relays only ciphertext. Neither the operator
  nor anyone who steals the database or backups can read note content.
- Anyone can self-host in a few minutes with one Docker container that serves the sync API and
  the PWA.
- No app-store gatekeeping and no paid Apple account. The PWA installs from the server, and the
  Mac agent is built from source and signed with a local certificate (§10).
- An AI coding assistant can complete the whole setup (server, Mac agent, phone) by following
  `docs/setup/LLM_SETUP.md`. The human only does the steps that need a person: granting macOS
  permissions, typing passwords, saving the recovery key, and tapping on the phone.

**Non-goals for v1**

- Replacing Stickies on the Mac. Stickies stays the editor there.
- Syncing window position or size from the phone. Layout belongs to the Mac.
- Full fidelity for embedded images on the phone. They are shown as read-only placeholders.
- Sharing notes between users, or several Macs per account. The key and data design leaves room
  for both (see §12).

---

## 2. What we know about Stickies

Checked on macOS 26.6.2 (Tahoe):

```
~/Library/Containers/com.apple.Stickies/Data/Library/Stickies/
├── .SavedStickiesState            # XML plist: array of per-note window state
├── 2D4F8A13-….rtfd/TXT.rtf        # one RTFD bundle per note, named by UUID
├── 7C21E9D0-….rtfd/
└── …
```

`.SavedStickiesState` is an array of dictionaries, one per note:

| Key | Example | Use |
|---|---|---|
| `UUID` | `5B9E04A7-…` | Joins to the `.rtfd` bundle name. This is the stable note ID. |
| `StickyColor` | `{Red, Green, Blue, Alpha}` | Note color. Map it to the 6 named Stickies colors. |
| `Frame` | `{{1, 69}, {422, 1010}}` | Window frame in Cocoa screen coordinates. Used to match windows (§4.4). |
| `ExpandedSize`, `ExpandFrameY` | | Collapsed or expanded state |
| `Floating`, `Translucent` | `false` | Window flags (show read-only on the phone) |
| `ControlColor`, `SpineColor`, `HighlightColor` | | Derived theme colors (ignore) |

What this means for the design:

1. **Reading is easy.** Watch the directory with FSEvents, parse the RTFD with
   `NSAttributedString(rtfd:)` and parse the plist.
2. **Writing is the hard part.** Stickies is NSDocument-based and does not reload from disk
   while it runs. **Writing a note's file under a running Stickies breaks that note:** an
   autosave-conflict sheet appears and the note stops saving (ADR 0002, finding 6). It has
   practically no AppleScript support. A background app can edit text through AX, but can't
   activate Stickies, so menu formatting is out of reach (ADR 0002).
3. **Permissions.** Reading the Stickies container needs **Full Disk Access**. The "access data
   from other apps" consent is not relied on, because it was prompted again after rebuilds, and a
   pending prompt blocks `open()` for minutes (ADR 0001 finding 8, ADR 0002 finding 8). Writing
   into the live app needs **Accessibility**.

Points 2 and 3 are why the Mac side has to be a native helper.

---

## 3. Architecture

```
 ┌──────────────────────────── Mac ─────────────────────────────┐
 │  Stickies.app ◄──── AX writes (live) ─────┐                  │
 │      │ saves                              │                  │
 │      ▼                                    │                  │
 │  ~/Library/Containers/…/Stickies/ ─FSEvents─► stickeez agent (Swift, LaunchAgent)
 │                                           │  • StickiesBridge   • Automerge docs (plaintext, local)
 │                                           └─ • E2EE sync client • keys in login Keychain       
 └───────────────────────────────────────────────────────────┬──┘
                                                             │ WSS: encrypted change blobs only
                                          ┌──────────────────▼──────────────────┐
                                          │  stickeez-server (Docker)           │
                                          │  • accounts, invites, quotas, admin │
                                          │  • auth: passwords, passkeys,       │
                                          │    device sessions, pairing relay   │
                                          │  • per-user append-only blob log    │
                                          │    (ciphertext; never decrypts)     │
                                          │  • serves the PWA                   │
                                          │  • SQLite                           │
                                          └──────────────────▲──────────────────┘
                                                             │ same origin: HTTPS + WSS
                                          ┌──────────────────┴──────────────────┐
                                          │  stickeez PWA (iPhone Home Screen)  │
                                          │  • pager + ProseMirror editor       │
                                          │  • Automerge docs in IndexedDB      │
                                          │  • WebCrypto keys (non-extractable) │
                                          └─────────────────────────────────────┘
```

### Key decision: CRDT documents on clients, encrypted change log on the server

- Each note, plus one per-user index, is an **Automerge document**. Clients hold the plaintext
  docs locally and are the only places merging happens.
- When a client changes a doc, it takes the new Automerge **change bytes**, encrypts them and
  pushes them to the server as an opaque **blob**. The server gives each blob a per-user sequence
  number, stores it and relays it to the user's other connected devices.
- Clients decrypt incoming blobs and call `applyChanges`. Automerge changes are content-addressed
  and applying them is idempotent, so duplicates, reordering and replays are harmless.
- Why not the standard automerge-repo sync server? Its sync protocol needs the server to read the
  documents, which end-to-end encryption rules out. The replacement is a small "dumb relay"
  protocol (§7.3). It is also simpler: the server has **no Automerge dependency**, and the Mac only
  needs `automerge-swift` core, not `automerge-repo-swift`.

Why CRDTs at all: concurrent and offline edits merge character by character, like Apple Notes.
The Mac side only sees whole-file snapshots, and Automerge's `updateText` turns them into minimal
operations. Forking at old heads (§4.3) makes "Mac was closed while the phone edited" merge
correctly.

### Key decision: one TypeScript monorepo for the server and PWA

The server and PWA share API types, message schemas (`zod`) and the blob envelope format through
`packages/shared`. The server serves the built PWA from the same origin, which keeps auth simple
(no CORS) and keeps versions in step.

---

## 4. Mac agent (`apps/mac`)

A SwiftUI menu-bar app. It is **not sandboxed**, **not in the Mac App Store**, and **not signed
with a paid Apple Developer ID**. Each user builds it from source and signs it with a self-signed
certificate created on their own Mac (§10.1). Because the app is built locally, Gatekeeper never
quarantines it. Because the signing identity stays the same across rebuilds, macOS permissions
and Keychain access survive updates.

Design constraints that follow from having no paid Apple developer account:

- **No restricted entitlements:** no App Groups, no data-protection Keychain access groups, no
  iCloud. Use only APIs that work for an app signed with a self-signed certificate.
- **Keychain:** use the login (file-based) Keychain. Without an Apple Team ID, each item is
  bound to the **exact build** that created it, so a rebuild can't read it (`errSecAuthFailed`,
  verified in ADR 0001). `update.sh` therefore performs a **secret handoff**: the installed build
  exports its secrets directly into the new build, which re-creates them. If the handoff was
  skipped, the agent asks the user to sign in again and recovers the account key by pairing from
  the phone or with the recovery key.
- **Permissions:** TCC grants (Accessibility; Full Disk Access to be confirmed) **do** survive rebuilds, because they follow the
  explicit designated requirement (verified in ADR 0001).
- **Secure Enclave:** don't depend on it. The device key-agreement key is a software P-256 key
  stored in the Keychain. If Phase 0 shows that `SecureEnclave.P256` works with a self-signed
  identity, use it as an opportunistic upgrade.
- **Updates:** no Sparkle. The update path is a script that rebuilds from a verified tag (§10.1).

### 4.1 Always running

- **Launch and keep-alive:** register a bundled LaunchAgent with
  `SMAppService.agent(plistName:)`, using `RunAtLoad = true` and `KeepAlive = { SuccessfulExit =
  false }`. launchd starts the agent at login and **restarts it if it crashes**. A deliberate
  *Quit* exits with code 0, so it stays quit until the next login or until the user opens it.
  - launchd runs a small launcher (`Stickeez launch`), not the app: an app started directly by
    launchd doesn't get its Full Disk Access (its reads of Stickies' folder hang). The launcher
    opens the app through LaunchServices and waits; it exits 0 if the app left a quit marker and
    1 otherwise, which is what launchd sees.
  - Replacing the app breaks the registered job (exit 78, `EX_CONFIG`) until it's registered
    again, which only takes once the new build has been opened. `update.sh` handles this.
- **Pause instead of quit:** the menu offers *Pause syncing for 1 hour / until tomorrow* as the
  usual way to stop syncing, and *Quit* explains that changes will catch up on the next launch.
- **Sleep and network:** reconnect on `NSWorkspace.didWakeNotification` and on `NWPathMonitor`
  changes, with exponential backoff and jitter. Run a full reconcile (§4.3) after every wake,
  since FSEvents may have been coalesced.
- **Stickies lifecycle:** watch `NSWorkspace` launch and terminate notifications for
  `com.apple.Stickies` to switch between the live AX write path and the direct file write path
  (§4.4).
- **Footprint:** stay idle-friendly, with no polling while connected (WebSocket plus FSEvents
  only). App Nap is disabled only while a sync is in progress.

### 4.2 Components

| Module | Responsibility |
|---|---|
| `StickiesReader` | FSEvents watcher (debounced about 250 ms) plus a full directory scan. Produces a `StickySnapshot` (uuid, attributed text, color, flags, frame, z-order). |
| `StickiesWriter` | Applies merged state to Stickies (§4.4). |
| `NoteMapper` | Converts between `NSAttributedString` and Automerge text with marks (§6.2). |
| `DocStore` | Plaintext Automerge docs plus per-note bridge state, persisted in `~/Library/Application Support/stickeez/` (file protection on, excluded from Time Machine; Stickies itself is the user-visible copy). |
| `SyncClient` | E2EE log sync (§7.3): an outbox of pending encrypted blobs, a cursor (last server sequence number) and reconnect logic. |
| `KeyManager` | Account key and device key-agreement key (software P-256) in the login Keychain, with access limited to the Stickeez signing identity; recovery and rotation flows (§8). |
| `PermissionDoctor` | Checks the actual state of permissions, not just the toggles: `AXIsProcessTrusted()`, a real read of the Stickies directory (Full Disk Access), done **on a background thread with a short timeout** because a pending consent blocks `open()` for minutes, and an AX query on Stickies. Nothing touches the Stickies container until this check passes. Detects **stale permissions** (the switch is on in System Settings but the current build isn't trusted) and walks the user through removing and re-adding the app. |
| UI | Menu bar status ("Synced · 2 s ago", "Offline · 3 changes queued", "Paused", "Permissions need attention", errors). Onboarding (server URL → sign in or create account with invite → recovery key → permissions). *Add phone*. Devices. Pause. Logs. |
| CLI mode | The same binary supports headless subcommands for scripts and AI assistants: `stickeez doctor --json`, `stickeez status --json`, `stickeez version`. These are read-only and never print secrets. |

### 4.3 Bridge correctness: three-way merge via forked heads

This rule makes both real-time sync and catch-up after downtime correct. For every note the agent
stores **`bridgeHeads`**, the Automerge heads at which Stickies on disk and the doc last agreed,
plus a hash of that on-disk snapshot.

**When Stickies' copy changes** (FSEvents, or the scan on launch or wake):

1. Fork the doc at `bridgeHeads`, which is the version Stickies last agreed with.
2. On the fork, call `updateText` with the current Stickies text and reconcile marks and metadata.
   That records exactly the user's Mac-side edits *relative to what Stickies last saw*.
3. Merge the fork into the main doc. Any remote edits that arrived meanwhile merge
   concurrently and nothing is reverted.
4. Encrypt and push the new changes. If the merged result differs from what Stickies has (because
   remote changes were also pending), queue a write (§4.4). After the write, set `bridgeHeads` to
   the current heads.

Applying `updateText` to the *main* doc instead would silently undo phone edits Stickies hasn't
seen yet. This rule is easy to get wrong and needs dedicated tests (§13).

**On launch (catch-up after the agent was quit or the Mac was off):**

1. Connect, then pull every blob after the stored cursor (paginated). Decrypt and apply.
2. Do a full scan of the Stickies directory and compare it with the stored per-note snapshot
   hashes:
   - **Changed note:** forked-heads merge, as above.
   - **New UUID:** create a doc.
   - **Missing UUID:** tombstone it, subject to the bulk-delete guard (§4.5).
3. Write the merged results into Stickies (§4.4). Notes created on the phone while the Mac was off
   are created in Stickies now. Notes deleted on the phone are closed.
4. Push the outbox.

**Mac → server latency:** Stickies autosaves about 2 s after an AX edit (ADR 0002); the delay
after real keystrokes is still to be measured. If saving is slow, add an AX observer (`kAXValueChangedNotification`) as an early signal, and keep
the files as the source of truth.

### 4.4 Writing into Stickies

See ADR 0002 for the evidence behind this section.

**Hard rule: never write Stickies files while Stickies is running.** Check `NSRunningApplication`
immediately before every file write. One such write silently stops that note from saving.

**A. Stickies running: background edits through the Accessibility API (text only)**

- **Window ↔ UUID matching:** compare each `AXWindow`'s frame with `.SavedStickiesState`,
  converting Cocoa's bottom-left coordinates to AX's top-left. Fall back to comparing text. Cache
  the mapping and re-validate before every write.
- **Text:** compute the minimal changed range, set `AXSelectedTextRange` to it, then set
  `AXSelectedText`. Never replace the whole `AXValue`, which would strip formatting.
- **New note:** press *File → New Note* (works in the background), set the text, then bind the
  new `.rtfd` UUID. It gets the default color; a chosen color is queued as below.
- **Formatting, color and delete are not possible in the background:** menu items act on the key
  window, and a background app can't make Stickies frontmost on macOS 26. These go into the
  *closed-Stickies queue* (B).
- **Don't fight the user:** if the target note is focused and the user is typing, wait until
  they've been idle for about 1.5 seconds. Save and restore the selection.

**B. Stickies not running: direct file writes, and the closed-Stickies queue**

- Write `<uuid>.rtfd` and update `.SavedStickiesState` atomically (temp file, then rename).
- Queued formatting, color and delete changes are applied directly when Stickies isn't running,
  or by a short **quit → write → relaunch** cycle when the user has been idle for a while (about
  5 minutes) and no note has unsaved changes. Relaunch without activating Stickies. The menu shows
  the number of waiting changes and *Apply now*; the phone shows them as *pending on Mac*.
- The same cycle is the whole write path for users who won't grant Accessibility.
- Verified in ADR 0002 (findings 9, 10 and 13): an idle Stickies quits in about 50 ms and
  relaunches in the background in about 1.6 s, and files written meanwhile are shown with their
  formatting. If Stickies doesn't quit within a few seconds, abandon the cycle without writing.
- Detect deleted notes from the `.rtfd` folders; `.SavedStickiesState` lags behind (ADR 0002,
  finding 7).

### 4.5 Safety rails (required before any write code ships)

- Snapshot the Stickies directory on first run and daily after that to
  `~/Library/Application Support/stickeez/backups/` (keep the last 14).
- **Bulk-delete guard:** if more than 50% of notes (or more than 5) would be deleted in one
  reconcile, from either direction, pause and ask the user.
- Include a "Dry run" developer toggle that logs intended writes without performing them.

---

## 5. PWA (`web/`)

**Stack:** Vite + TypeScript + React, `vite-plugin-pwa` (service worker + manifest), ProseMirror
with `@automerge/prosemirror`, `@automerge/automerge` + `@automerge/automerge-repo` **used locally
only** (IndexedDB storage and DocHandles for the editor binding, with no network adapter; our sync
layer moves the encrypted changes), WebCrypto for all cryptography, `@simplewebauthn/browser`, and
a small QR decoder (`jsQR`). There are no third-party scripts or CDNs.

### 5.1 Installability and iOS specifics

- The manifest uses `display: "standalone"` and includes icons and `apple-touch-icon`. The install
  hint says *Share → Add to Home Screen*.
- **Install first, then pair.** On iOS, a Home Screen app has storage separate from Safari. In a
  Safari tab, onboarding shows only the install guide. Pairing and sign-in happen inside the
  installed app.
- **Storage durability:** call `navigator.storage.persist()`. Home Screen apps are exempt from
  Safari's 7-day eviction (verify in Phase 0). If the local keys are ever lost, the device
  recovers through re-pairing, the recovery key or passkey PRF (§8.4).
- **Keyboard:** use `visualViewport` to keep the toolbar above the keyboard, and
  `env(safe-area-inset-*)` for insets.

### 5.2 Screens

1. **Onboarding:** install guide → *Pair with your Mac* (scan the QR code in-app, or type the
   code) or *Sign in* (passkey or password, then unlock with passkey PRF or the recovery key).
2. **Pager (main screen):** horizontal `scroll-snap` with one full-width page per active note, in
   the Mac's window order, with page dots and the note's Stickies color. Each page has a
   ProseMirror editor bound to that note's doc. Only the current page and its neighbors are
   mounted. A toolbar holds B / I / U / S, color, delete, new and ‹ ›.
   - *Gesture conflict (to resolve in Phase 0):* swiping is enabled while the editor isn't
     focused. While editing, use ‹ › or swipe on the header.
3. **Overview grid:** every note as a colored tile.
4. **Recently Deleted:** tombstoned notes from the last 30 days, with Restore.
5. **Settings:** account, passkeys, devices (revoke), recovery key status, *Rotate encryption
   key*, sign out (which wipes local data), and diagnostics.
6. **Admin** (admin users only): users, invites, quotas, disable, delete. These screens show
   metadata only and never content.

### 5.3 Sync behavior

- Local Automerge docs live in IndexedDB. The app shell is precached, so the app opens instantly
  and works offline.
- Keep a WebSocket open while the app is visible. Reconnect and pull on `visibilitychange` or
  `pageshow`.
- The editor makes changes → collect `getChanges(before, after)` → encrypt → outbox → push.
- **Mac status banner:** the server knows each device's `last_seen_at`. If the user's Mac agent
  has been offline for more than 2 minutes, show *"Your Mac is offline — changes will reach
  Stickies when it's back."*

---

## 6. Data model

All documents below are **plaintext only on clients**. The server sees only the opaque `docId`.

### 6.1 Documents

**Per-user index document** (its `docId` is derived from the account key, so a new device can find
it):

```ts
{
  schemaVersion: 1,
  notes: {
    [noteId: string]: {          // Stickies UUID, or a new UUID for notes created on the phone
      docId: string,             // random 128-bit opaque ID used on the server
      order: number,
      deletedAt?: number,        // tombstone; purged after 30 days
      origin: "mac" | "web",
      boundToMac?: string        // device ID of the Mac that owns the Stickies window
    }
  },
  devices: {                     // trusted device public keys, authenticated by the account key
    [deviceId: string]: { name: string, kind: "mac" | "web", agreementPub: string, addedAt: number }
  }
}
```

Device display names live here, encrypted, rather than on the server.

**Per-note document:**

```ts
{
  schemaVersion: 1,
  text: string,                  // Automerge text with marks (§6.2)
  color: "yellow" | "blue" | "green" | "pink" | "purple" | "gray",
  floating: boolean, translucent: boolean, collapsed: boolean,   // read-only in the PWA
  attachments: { [id]: { kind: "image", placeholder: string } },
  updatedAt: number,
  updatedBy: string
}
```

### 6.2 Rich-text mapping

| Automerge mark | NSAttributedString (Mac) | ProseMirror (PWA) |
|---|---|---|
| `bold` / `italic` | font traits | `strong` / `em` |
| `underline` / `strikethrough` | `.underlineStyle` / `.strikethroughStyle` | `underline` / `strike` |
| `color` (`#RRGGBB`) | `.foregroundColor` | `textColor` |
| `fontSize` (pt) | font point size | `fontSize` (relative) |
| `font` (family) | font family | `fontFamily`, falling back to the system font |

Attributes Stickeez doesn't model are never written back to the Mac. The AX writer edits only
changed ranges in place, so they survive.

### 6.3 Conflict semantics

- **Text:** CRDT merge with no lost characters.
- **Metadata:** last writer wins per field.
- **Delete vs. edit:** delete wins, and the content is kept in Recently Deleted.

---

## 7. Server (`server/`)

**Stack:** Node 24 LTS, TypeScript, Fastify (HTTP + static PWA), `ws`, `better-sqlite3`, `pg`, `@node-rs/argon2`,
`jose` (JWT), `@simplewebauthn/server`, `zod`, `pino`, `vitest`. **No Automerge and no content
crypto.** The server never holds a key that can decrypt notes.

**Storage:** SQLite in the data directory by default; Postgres when `STICKEEZ_DATABASE_URL` (or
`DATABASE_URL`) is set, for hosts without a persistent disk such as Heroku. The store is written
once against a small async interface (`server/src/db/database.ts`) in SQL both understand.
Postgres transactions lock the rows they read and then write (`FOR UPDATE`); SQLite transactions
are serialized. The whole server test suite runs against both.

### 7.1 Multi-user model

- **Roles:** `admin` and `user`. The first account is created with the one-time setup token the
  server prints on first boot (or with `stickeez-server user create --admin`), and becomes admin.
- **Invites, no open signup:** an admin creates an invite (CLI or admin screen) and gets a
  single-use link or code that expires in 7 days. The invitee creates their account **only from
  the Mac agent's onboarding**. The PWA can't create accounts.
- **A Mac is required.** Only a Mac agent can initialize an account's encryption keys. The first
  admin picks their password through the setup URL in a browser, but that account has no keys
  until it signs in from a Mac agent. Until then the server marks the account `uninitialized`, and
  the PWA refuses pairing and sign-in for it with *"Finish setup on your Mac first."*
- **Isolation:** every table is keyed by `user_id`, and every query is scoped by the authenticated
  user. Isolation is enforced in one data-access layer, not repeated in each route, and covered by
  cross-user tests (§13).
- **Quotas** (configurable per user and globally): total blob bytes, blob count, max blob size,
  devices and push rate. Exceeding a quota returns a clear error, and clients show "Server storage
  full — contact your admin".
- **What admins can do:** list users (username, created, last seen, bytes used), disable or enable,
  delete (which wipes all their blobs), reset a password and revoke devices. **What admins cannot
  do:** read or restore content. A password reset grants a session but no ability to decrypt, so
  an admin, or an attacker with admin access, can't use it to read a user's notes.

### 7.2 SQLite schema (sketch)

```sql
users(id, username UNIQUE, password_hash NULL, role, disabled_at, created_at,
      key_epoch, log_id)                                  -- log_id changes if the log is reset
invites(code_hash, created_by, role, expires_at, used_by, used_at)
passkeys(id, user_id, credential_id UNIQUE, public_key, sign_count, transports, device_id,
         created_at, last_used_at)
devices(id, user_id, kind /* mac|web */, state /* pending|active|revoked */, agreement_pub,
        created_at, last_seen_at, revoked_at)
refresh_tokens(id, device_id, token_hash, family_id, expires_at, used_at, revoked_at)
pairing(id_hash, user_id, initiator_device, joiner_device NULL, joiner_pub NULL, joiner_mac NULL,
        envelope NULL, expires_at, attempts, state)
key_envelopes(user_id, epoch, kind /* recovery|device|passkey_prf */, device_id NULL,
              credential_id NULL, envelope)               -- wrapped account keys (opaque)
blobs(user_id, seq, doc_id, kind /* changes|snapshot */, epoch, device_id, covers_seq NULL,
      size, ciphertext, created_at, PRIMARY KEY(user_id, seq))
quotas(user_id NULL /* NULL = default */, max_bytes, max_blobs, max_devices, ...)
audit_log(id, user_id, device_id, event, ip, user_agent, at)
```

### 7.3 Encrypted sync protocol (WebSocket `/v1/sync`)

Messages are JSON, with ciphertext sent as binary frames or base64. The cursor is **per user**: one
`seq` space for all of a user's docs.

| Direction | Message | Meaning |
|---|---|---|
| C→S | `auth {token}` | Must be the first message (within 5 s). Sending it again with a fresh token for the same device extends the session; otherwise the socket closes (4001) when the token expires |
| S→C | `hello {logId, headSeq, keyEpoch, deviceId}` | `logId` mismatch → client re-uploads its full state (the server lost data or was restored from backup) |
| C→S | `pull {after, limit}` | Page through the log (also available as `GET /v1/log`) |
| S→C | `blobs [{seq, docId, kind, epoch, deviceId, ciphertext}]`, `caughtUp {seq}` | |
| C→S | `push {clientId, docId, kind, epoch, coversSeq?, ciphertext}` | Upload changes or a snapshot |
| S→C | `ack {clientId, seq}` | The blob is also sent live (`blobs {live: true}`) to the user's other sockets |
| S→C | `error {clientId?, code, message}` | A refused push (`quota_exceeded`, `blob_too_large`, `wrong_epoch`, `rate_limited`, …). The client keeps the blob in its outbox |
| C→S | `purge {docId}` | After a tombstone expires, delete all blobs for that doc. Answered with `purged {docId, removed}` |
| S→C | `revoked`, `keyRotated {epoch}`, `quota {...}` | Control messages |

- **Compaction:** when a doc has more than 200 change blobs or more than 512 KB, a client uploads
  an encrypted `snapshot` (`Automerge.save`) with `coversSeq = N`. The server then deletes that
  doc's `changes` blobs with `seq ≤ N`. Applying a snapshot and then later changes is idempotent,
  so concurrent compactions are harmless.
- **Offline outbox:** clients persist unsent blobs and retry until acked. Re-sending is safe
  because Automerge deduplicates by change hash.
- The server checks that `docId` is a well-formed random ID, enforces quotas and size limits, and
  otherwise treats payloads as opaque.

### 7.4 HTTP API

| Method & path | Purpose |
|---|---|
| `POST /v1/accounts` | create an account with an invite code |
| `POST /v1/auth/login` · `/passkey/*` · `/refresh` · `/logout` | sessions (§8.2) |
| `POST /v1/pairing` · `GET /v1/pairing/:id` · `POST /v1/pairing/:id/{join,approve}` | E2EE pairing relay (§8.3) |
| `GET/PUT /v1/keys/envelopes` | wrapped account-key envelopes for recovery, devices and passkey PRF |
| `POST /v1/keys/rotate` | start or complete an epoch rotation (§8.5) |
| `GET /v1/devices` · `DELETE /v1/devices/:id` | list or revoke devices |
| `GET /v1/me` · `GET /v1/log?after=` | profile, log paging |
| `/v1/admin/*` (admin) | users, invites, quotas |
| `GET /healthz` | liveness + config warnings |
| `GET /*` | the PWA |

**CLI:** `stickeez-server user create|invite|disable|delete|reset-password|list`,
`stickeez-server quota set`, `stickeez-server backup <path>`. There's no `export` command, because
the server can't decrypt. Export is a client feature: *Export all notes (Markdown/JSON)* in the
PWA and the Mac agent.

---

## 8. Authentication, encryption and key management

### 8.1 Threat model

| Adversary | Protected? |
|---|---|
| Network attacker | Yes. TLS, plus end-to-end encryption underneath it. |
| Stolen server database or backups | **Yes.** Ciphertext only. Passwords are Argon2id hashes. |
| Curious server operator reading data at rest or in transit | **Yes**, for the Mac agent. For the PWA, only as long as the operator serves honest JavaScript (see "PWA caveat" below). |
| Malicious operator serving modified PWA code | **No.** A web client can't fully defend against its own server. Mitigated by the Mac-side verification below; the real fix is to host it yourself or trust your host. |
| Other users on the same server | Yes. Authorization isolation plus separate keys. |
| Lost or stolen phone | Revoke the device, then rotate keys. Data already on the phone is protected only by iOS device encryption. |
| XSS, CSRF, cross-site WebSocket hijacking in the PWA | Hardened (§8.6). Keys are non-extractable WebCrypto keys, so XSS can't steal them, though it can still misuse them while running. |
| Tampered source code at build time (a compromised repo mirror or dependency) | Partly. Release tags are signed by maintainers and the install script verifies the signature. Dependencies are pinned (`Package.resolved`, `pnpm-lock.yaml`). There's no Apple notarization scan. |
| The user's AI assistant sees secrets | Prevented by design. Every secret (password, invite code, recovery key, pairing code, account key) goes in only through the GUI. Scripts and `--json` output never print them, and the LLM guide forbids asking for them (§10.3). |

**What the server can still see (metadata):** usernames, number of docs and devices, blob sizes
(padded) and timing, device kinds, IP addresses and user agents.

**PWA caveat and its mitigation:** the Mac agent ships a manifest of hashes for each official PWA
release. Once a day, it fetches the server's `index.html` and the assets it references and checks
them against the manifest, then warns if they differ: *"The web app on this server doesn't match
Stickeez v1.4.2."* That catches a tampered deployment. It can't catch targeted serving, so the docs
say plainly: **only use a server whose operator you trust with your notes on the phone.**

### 8.2 Authentication (who you are to the server)

Authentication to the server and encryption keys are **independent**. Knowing the login password
reveals nothing about the encryption keys.

- **Passwords:** Argon2id (`m=64MiB, t=3, p=1`), minimum 12 characters, checked against a
  common-password list. Rate-limited per IP and per username. Responses are generic to prevent
  user enumeration. Disabled users are rejected.
- **Passkeys (WebAuthn)** are the primary sign-in on the phone. The RP ID is the server's domain.
- **Device sessions:** every Mac agent and installed PWA is its own `devices` row.
  - **Access token:** EdDSA JWT, 15 minutes, with `sub`, `did`, `role` and `jti`.
  - **Refresh token:** 256 bits, stored as a SHA-256 hash, rotated on every use, with family reuse
    detection (reuse revokes the whole family).
  - **Mac:** both tokens in the Keychain, sent as `Authorization: Bearer`.
  - **PWA:** refresh token in an `HttpOnly; Secure; SameSite=Strict; Path=/v1/auth` cookie, access
    token in memory only.
- **WebSocket:** first-message auth. Revocation or expiry closes the socket with code 4001.

### 8.3 Encryption

**Keys**

| Key | What | Where it lives |
|---|---|---|
| **Account key (AK)** | 256-bit random per user, per *epoch* | Mac: login Keychain, with access limited to the Stickeez signing identity<br>PWA: non-extractable WebCrypto HKDF `CryptoKey` in IndexedDB |
| **Doc key** | `HKDF-SHA256(AK_epoch, salt = userId, info = "stickeez/v1/doc/" + docId)` | Derived on demand |
| **Index doc ID** | `HKDF(AK, info = "stickeez/v1/index-id")`, truncated to 128 bits | Derived, so any device holding AK can find the index |
| **Device agreement key** | P-256 ECDH key pair per device | Mac: software key in the login Keychain (Secure Enclave only if Phase 0 shows it works with a self-signed identity)<br>PWA: non-extractable WebCrypto key |
| **Recovery key** | 256-bit random, shown once as Crockford base32 in groups (`XXXX-XXXX-…`) | The user's password manager or paper. Never stored by stickeez. |

**Blob encryption:** AES-256-GCM through **WebCrypto and CryptoKit natively**, so neither client
needs a crypto library.

- **Nonce:** a random 96-bit nonce per blob. Doc keys are per-doc and each doc sees few
  encryptions, which keeps us far below GCM's limits.
- **Additional authenticated data (AAD):** `"stickeez/v1" ‖ userId ‖ docId ‖ epoch ‖ kind`. This
  stops the server from swapping blobs between docs or users, or relabeling snapshots.
- **Padding:** plaintext is padded to the next power-of-two bucket (at least 256 B) to blur
  sizes.
- **Envelope:** `{v:1, epoch, nonce, ct}`. The version field allows changing algorithms later.

**Account key backups on the server** (`key_envelopes`, all opaque to the server):

- **`recovery`:** AK wrapped with `HKDF(recoveryKey)`.
- **`device`:** AK wrapped with ECDH to that device's agreement public key. Used during key
  rotation.
- **`passkey_prf`:** AK wrapped with a key derived from the **WebAuthn PRF extension** of a
  specific passkey (iCloud Keychain passkeys on iOS 18+). A phone whose storage was wiped can sign
  in with its passkey *and* unlock its data without the Mac. If PRF isn't supported, the user falls
  back to re-pairing or the recovery key.

### 8.4 Account creation, pairing and recovery

**Creating an account** (Mac only):

1. Enter the invite code, username and password → `POST /v1/accounts`.
2. The Mac generates AK (epoch 1) and a recovery key, and uploads the `recovery` envelope.
3. The Mac **shows the recovery key** with *Save to file…*, *Copy* and *I've saved it*. Saving
   is **optional**. *Skip for now* is allowed after one clear warning: *"If you lose all your
   devices and this key, your notes cannot be recovered by anyone, including your server admin."*
   If the user skips, the menu bar and the PWA settings show a persistent, dismissible "No
   recovery key saved" reminder. Stickeez never stores the key, so it can't be shown again, but
   any active device can generate a new one later (see "Recovery key regeneration" below).
4. The Mac creates the index doc and starts syncing.

**Pairing a phone (an authenticated key exchange through an untrusted server):**

1. Mac: `POST /v1/pairing` → `pairingId`. The Mac generates a secret `S` that never leaves the
   two devices:
   - **QR** (preferred, scanned with the camera inside the PWA): carries `pairingId` and a 256-bit
     `S`.
   - **Typed code** (fallback): 16 base32 characters, a 20-bit lookup ID plus a 60-bit `S`, such as
     `K7QM-3XPD-9RTV-WC4H`.
   - Either way it is single-use, expires in 10 minutes and allows 5 attempts.
2. Phone: generates its agreement key pair and calls `POST /pairing/:id/join` with
   `{phonePub, tag: HMAC(K_S, "join" ‖ phonePub)}`, where `K_S = HKDF(S)`. The server creates a
   **pending** device session for the phone. Pending sessions can't read the log.
3. Mac: fetches the join and **verifies the tag**. The server doesn't know `S`, so it can't
   substitute its own key.
4. Mac: makes an ephemeral key pair and computes `KEK = HKDF(ECDH(eph, phonePub), salt = S)`. It
   encrypts `{AK_epoch, epoch, userId}` and uploads it with
   `{ephPub, envelope, tag: HMAC(K_S, "approve" ‖ ephPub ‖ envelope)}`. The server marks the phone
   **active**.
5. Phone: verifies the tag, derives the KEK, unwraps AK into a non-extractable key, and writes
   itself into the index doc's `devices`. It then offers *Create a passkey*, and if PRF is
   available, uploads a `passkey_prf` envelope.

Because `S` is mixed into the KDF and authenticates both public keys, the server can't
man-in-the-middle the exchange without guessing `S` online inside the 10-minute window. That's why
the typed code needs at least 60 bits.

**Signing in again** (storage wiped, new browser, or a new Mac):

1. Authenticate with a passkey or password.
2. Unlock AK with passkey PRF if available. Otherwise pair from another active device, or enter
   the recovery key.

**Recovery key regeneration:** in Settings, an active device can create a new recovery key and
replace the `recovery` envelope.

### 8.5 Device revocation and key rotation

- **Revoke** (from any active device or an admin): this takes effect immediately on the server —
  sessions are killed, sockets closed, pending pushes rejected.
- **Rotate** (offered right after revoking and recommended; also available manually). An active
  device:
  1. generates `AK_{e+1}`;
  2. uploads a `device` envelope for each remaining trusted device (public keys come from the
     encrypted index doc, so the server can't inject a device);
  3. generates and shows a **new recovery key**;
  4. re-encrypts and uploads a `snapshot` of every doc under the new epoch;
  5. calls `POST /v1/keys/rotate {epoch: e+1}`.
  
  The server then broadcasts `keyRotated`, and after a grace period it deletes blobs and envelopes
  from older epochs. Other devices pick up their `device` envelope when they next connect.
- A revoked device keeps whatever it already decrypted. Rotation protects data written after it.

### 8.6 Web hardening

- HTTPS and WSS only, with HSTS. Clients refuse `http://` except on `localhost`.
- **CSRF and cross-site WebSocket hijacking:** check `Origin` against `STICKEEZ_PUBLIC_URL` on WS
  upgrades and on every state-changing request. Cookies are `SameSite=Strict`, and request bodies
  are JSON only.
- **CSP:** `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; object-src 'none';
  base-uri 'none'; frame-ancestors 'none'`. Automerge needs WASM, which is why `wasm-unsafe-eval`
  is allowed. Also send `nosniff`, `Referrer-Policy: no-referrer` and `Permissions-Policy`
  (camera only from `'self'`).
- Note content is never parsed as HTML outside ProseMirror's schema parser, and there's no raw
  `innerHTML`.
- The service worker caches only the shell and static assets, never `/v1/*` responses. Sign-out
  deletes IndexedDB, caches and keys.

---

## 9. Self-hosting

- **Image:** `ghcr.io/<org>/stickeez:<version>` (amd64 and arm64, distroless, non-root). It
  contains the server and the PWA, and all state lives in `/data`.
- **`deploy/docker-compose.yml`:** Stickeez plus **Caddy** for automatic TLS. Set
  `STICKEEZ_DOMAIN` and run `docker compose up -d`. A trusted certificate is **required** for
  service workers, passkeys and Home Screen install.
- **Alternatives:** Tailscale (`tailscale serve` with `*.ts.net` certificates; the phone needs
  Tailscale connected to sync), Heroku (`heroku.yml`, `app.json`, Heroku Postgres;
  `docs/setup/heroku.md`), or a bare Node install.
- **Config:** `STICKEEZ_PUBLIC_URL` (required; used for the WebAuthn RP ID and Origin checks),
  `STICKEEZ_DATA_DIR`, `STICKEEZ_DATABASE_URL` / `DATABASE_URL` and `STICKEEZ_DATABASE_SSL`
  (off, verify, no-verify), `STICKEEZ_PORT` / `PORT`, `STICKEEZ_DEFAULT_QUOTA_MB`,
  `STICKEEZ_MAX_BLOB_KB` (hard per-blob ceiling, default 4096), `STICKEEZ_LOG_LEVEL`,
  `STICKEEZ_TRUST_PROXY`.
- **Keepalive:** the server pings every sync socket every 25 s, so proxies that drop idle
  connections (Heroku: 55 s) don't, and a peer that misses a pong is dropped.
- **First boot:** the server prints a one-time admin setup URL to its logs. An AI assistant running
  the deployment passes this URL to the human, who opens it and picks the admin password
  themselves. The URL expires after first use or after 1 hour.
- **`stickeez-server doctor --json`:** checks that the public URL is reachable over trusted TLS,
  WebSocket upgrades work through the proxy, the data dir is writable, the clock is in sync, and an
  admin exists. Used by the LLM guide to verify each step.
- **Backups:** `stickeez-server backup` takes a consistent SQLite snapshot of ciphertext only, so
  backups are safe to store anywhere. Restoring an older backup changes `log_id`, which makes
  clients re-upload any newer local state automatically. With Postgres, use the host's backups
  (or `pg_dump`) and run `stickeez-server mark-restored` after restoring one, for the same reset.
- **Upgrades:** migrations run on boot. The PWA shows "Update available — reload". Each GitHub
  release publishes the PWA hash manifest that the Mac agent uses for verification (§8.1).

---

## 10. Distribution and setup

| Component | Channel | Apple account needed? |
|---|---|---|
| Server + PWA | One GHCR image (or `docker build` from source). The PWA is installed from the server. | No |
| Mac agent | **Built from source on each user's Mac** with `scripts/mac/install.sh`, signed with a local self-signed certificate | No |

There are no prebuilt Mac binaries. Downloaded, unsigned apps would trip Gatekeeper, and their
macOS permissions would reset on every update.

### 10.1 Mac build-from-source pipeline

Requirements: macOS 15 or later, and **Xcode Command Line Tools** (`xcode-select --install`).
Full Xcode is **not** required (verified in ADR 0001, finding 10). `preflight.sh` **builds a tiny
test package** instead of trusting version numbers. A real Mac failed with up-to-date tools
because of orphaned files from an old Swift install. On failure, it diagnoses known breakages and
prints the fix for the human to run.

All scripts in `scripts/mac/` are **idempotent**. They support `--json` for machine-readable
results and `--dry-run`, and use documented exit codes, so an AI assistant can run them, check
them and retry safely.

| Script | What it does |
|---|---|
| `preflight.sh` | Checks the macOS version, CPU architecture, Command Line Tools, Swift version, free disk space, whether Stickies has any notes, and that the repo checkout is at a signed tag. Changes nothing. |
| `create-signing-identity.sh` | Creates a self-signed **code-signing** certificate named `stickeez Local Signing (<hostname>)` (EKU `codeSigning`, via `/usr/bin/openssl` → PKCS#12) inside a dedicated `stickeez-signing.keychain-db`. That keychain's random password is kept in a login keychain item, and the keychain is added to the user's search list (`codesign` won't find identities otherwise). No trust settings are needed: `codesign` accepts the untrusted identity. **No human step** (ADR 0001). Reuses an existing identity if there is one. |
| `build.sh` | Runs `swift build -c release`, assembles `Stickeez.app` (Info.plist, bundled LaunchAgent plist, icons), then runs `codesign --force --options runtime --sign "<identity>"` with an **explicit designated requirement** (`identifier "org.stickeez.agent" and certificate leaf = H"<sha1>"`), so that permissions and Keychain access stay stable across rebuilds. |
| `install.sh` | preflight → identity → build → copy to `~/Applications/Stickeez.app` (no admin rights needed) → register the LaunchAgent → launch → print the next steps for the human (grant permissions, sign in). |
| `update.sh` | `git fetch --tags` → **verify the signature on the target release tag** (maintainers' SSH signing keys are listed in `docs/setup/maintainers.allowed_signers`) → build into staging → stop the agent → **secret handoff** (`installed --handoff-export \| staged --handoff-import`, process to process, never printed) → replace the app → restart → `stickeez doctor --json`. |
| `uninstall.sh` | Stops and unregisters the agent and removes the app. Optionally removes local data and Keychain items, and optionally the signing identity. **Never touches the Stickies directory.** |

**Update notifications:** once a day the agent checks the GitHub Releases API (unauthenticated,
version only) and shows *"Stickeez v1.3.0 is available — run `scripts/mac/update.sh` (or ask your
AI assistant)"*. The release notes say when an update must happen together with a server update.

### 10.2 Server setup

`deploy/` has three ready-to-use paths, each with an `.env.example` and a `verify` step:

- **Domain + Caddy:** the user needs a domain and a DNS A/AAAA record pointing at the server.
- **Tailscale:** no domain or open ports needed. Uses `tailscale serve`.
- **Heroku** (`docs/setup/heroku.md`), for people without a machine to host on. Fly.io or
  Railway with a volume would work with SQLite unchanged.

All paths finish with `stickeez-server doctor --json`, and then the human completes the admin
setup URL.

### 10.3 The LLM setup guide (`docs/setup/LLM_SETUP.md`)

A guide written for AI coding assistants (Claude Code, Codex, Cursor and others) to carry out
from start to finish with a human present. The repo-root `AGENTS.md` (with `CLAUDE.md` pointing to
it) tells any assistant opened in the repo: *"For installation, follow `docs/setup/LLM_SETUP.md`
exactly."* `docs/setup/SETUP.md` is the human-readable version, and both are generated from the
same step definitions so they can't drift apart.

**Structure**

1. **Contract and rules** at the top, stated as must/must-not:
   - Never ask the human for, read, log or repeat passwords, invite codes, recovery keys, pairing
     codes or tokens. Those are typed only into the Stickeez GUI or the browser.
   - Never modify `~/Library/Containers/com.apple.Stickies`.
   - Never disable SIP or Gatekeeper, never run `tccutil` or edit the TCC database, and never use
     `sudo` except in steps marked `[sudo]`.
   - Never skip a verify step, and never "fix" a failed step by improvising outside the
     troubleshooting table. Stop and report instead.
   - Run only commands from this guide and the repo's scripts.
2. **Interview:** a short list of questions for the assistant to ask the human. Where should the
   server run (existing server, home machine + Tailscale, Fly/Railway, or an existing Stickeez
   server someone else runs)? Is there a domain? Are you the admin, or did you receive an invite?
   The answers choose a path through the guide.
3. **Steps.** Each one has a stable ID (such as `MAC-04`) and the same fields:
   - **Goal:** one sentence.
   - **Run:** exact commands.
   - **Expect:** the expected `--json` output or exit code.
   - **Verify:** a command whose output proves the step worked.
   - **On failure:** a table matching error codes to fixes.
   - **`HUMAN` blocks:** the exact words for the assistant to say to the human. For example: *"Open
     System Settings → Privacy & Security → Accessibility and turn on Stickeez. Tell me when it's
     done."* The assistant then re-runs `stickeez doctor --json` to confirm.
4. **Human-only checkpoints**, marked clearly:
   - Granting **Full Disk Access** and **Accessibility** in System Settings.
   - Running any `[sudo]` command, which the human pastes into their own Terminal. An assistant's shell can't answer a `sudo` password prompt.
   - Opening the admin setup URL and choosing a password.
   - Creating or joining the account in the Mac agent, and saving the recovery key.
   - Installing the PWA on the iPhone, pairing and creating a passkey.
5. **Final acceptance check:** the assistant asks the human to type a word in a sticky, then
   checks `stickeez status --json` until `lastPushedAt` updates. It then asks the human to confirm
   the word appears on the phone.
6. **Maintenance runbooks:** updating, adding a second phone, revoking a lost device, moving the
   server, backups, and uninstalling.

**Keeping the guide correct:** each step's commands come from the same YAML definitions the
scripts' tests use. CI checks that every referenced script, flag and error code exists. Before
each release, a maintainer runs the guide with at least one AI assistant on a fresh macOS user
account and records the result in the release checklist.

---

## 11. Repository layout

```
stickeez/
├── AGENTS.md                   # points AI assistants at docs/setup/LLM_SETUP.md (CLAUDE.md → AGENTS.md)
├── apps/mac/                   # SwiftPM executable: StickeezAgent (menu bar + CLI mode), bundle resources, LaunchAgent plist
├── scripts/mac/                # preflight, create-signing-identity, build, install, update, uninstall
├── packages/
│   ├── StickiesBridge/         # Swift: Reader, Writer (AX + file), NoteMapper, backups
│   ├── StickeezCrypto/         # Swift: envelopes, HKDF, AES-GCM, pairing protocol (CryptoKit)
│   └── shared/                 # TS: protocol schemas (zod), envelope format, mark definitions
├── server/                     # TS: Fastify server, auth, blob log, admin, CLI
├── web/                        # TS: the PWA (Vite + React; crypto and pairing come from packages/crypto)
├── fixtures/
│   ├── rtfd/                   # RTFD ↔ marks golden fixtures
│   └── crypto/                 # cross-language test vectors (Swift ↔ TS must agree)
├── Dockerfile                  # server image (root: Heroku builds from the Dockerfile's directory)
├── deploy/                     # docker-compose, Caddyfile, fly.toml, railway.json
├── docs/
│   ├── setup/                  # LLM_SETUP.md, SETUP.md, steps/*.yaml (single source), maintainers.allowed_signers
│   └── …                       # this plan, self-hosting, security model & crypto spec, ADRs
├── .github/workflows/          # TS CI, Swift CI (build + sign with throwaway identity), guide lint, release (image, PWA hash manifest)
├── package.json                # pnpm workspace
├── LICENSE                     # Apache-2.0
└── README.md
```

---

## 12. Milestones

Each phase ends with something you can demonstrate. Phase 0 is a go/no-go gate.

### Phase 0: Technical spikes (about 2 weeks)

1. **Stickies persistence:** save latency and atomicity, and what happens to external writes while
   Stickies runs and after it relaunches.
2. **AX writing:** window matching, ranged replace that keeps formatting, New/Close/Color menus,
   applying edits without stealing focus. *Done: ADR 0002.*
3. **Forked-heads merge in `automerge-swift`:** fork at heads → `updateText` → merge, both offline
   and with concurrent remote edits. *Done: ADR 0003 (with a line-aware diff instead of
   `updateText`).*
4. **Crypto interop:** CryptoKit and WebCrypto produce identical HKDF, AES-GCM and P-256 ECDH
   results from shared test vectors. Check whether `SecureEnclave.P256` works with a self-signed
   identity (an optional upgrade). *Done: ADR 0004 (all match; the Secure Enclave works). Spec:
   `docs/security/crypto.md`.*
5. **iOS PWA on a real iPhone:** install, IndexedDB persistence after a week, storing a
   non-extractable `CryptoKey` in IndexedDB, passkeys and **PRF** in standalone mode, in-app camera
   QR scanning, ProseMirror with the iOS keyboard, swipe vs. select, reconnect after suspension.
6. **LaunchAgent behavior:** `SMAppService.agent` with `KeepAlive.SuccessfulExit = false` restarts
   after a crash but not after Quit, plus the TCC prompts on macOS 26. All of this under a
   **self-signed** build. *Done (2026-12-21, real install): works through a launcher (§4.1).
   Full Disk Access survives rebuilds with the stable self-signed identity; the weaker "access
   data from other apps" consent alone also makes Stickies readable, so setup checks Full Disk
   Access directly.*
7. **Free signing path:**
   - Can a self-signed code-signing certificate be created from a script, and which steps need the
     human?
   - Does `codesign` need the certificate to be trusted?
   - Do Accessibility, Full Disk Access and Keychain ACLs **survive a rebuild** with the explicit
     designated requirement?
   - Can the app be built with only the Command Line Tools (SwiftPM, including `automerge-swift`'s
     binary target)?
   - Does the "stale permission" detection work?

**Exit:** write a `docs/adr/` decision record for each of the Mac write strategy, the pager
gestures and passkey PRF support, plus a reviewed crypto spec (`docs/security/crypto.md`).

### Phase 1: Server foundation (multi-user and auth)

- pnpm monorepo, `packages/shared`, SQLite and migrations.
- Users, roles, invites, quotas, admin CLI, password login, passkeys, refresh rotation, devices,
  audit log, rate limits, security headers, Origin checks.
- Blob log with WebSocket protocol, pull/push/ack, broadcast, compaction and purge (exercised with
  fake ciphertext).
- Docker image, compose file with Caddy, CI.

**Exit:** tests show strict cross-user isolation (user A can't pull, push or purge user B's
`docId`s, even with guessed IDs), quotas are enforced, refresh-token reuse revokes the family, and
cross-origin WS upgrades are rejected.

*Done (2026-12-20): `server/test/` covers each exit criterion, and the Docker image was
smoke-tested. A 12-agent review (six areas, each finding adversarially verified) confirmed 25
issues, all fixed with regression tests (78 server tests). Deviations: Node 24 LTS instead of 22
(22 is in maintenance). Refresh tokens carry their lineage: presenting a spent token within 60 s,
before its successor was used, is a retry (lost response, or two tabs) and replaces the successor;
any other reuse, including presenting a replaced token, revokes the family **and the device**.
A browser (any request with an `Origin` header) can never act as a Mac device. Backups omit the
token-signing key. Pairing (§8.4) moves to Phase 3, and key rotation to Phase 5, as planned.*

### Phase 2: Crypto layer and Mac → server

- `StickeezCrypto` (Swift) and web crypto (TS) passing the shared test vectors.
- Mac: account creation with invite, recovery key flow, `KeyManager`, LaunchAgent, `DocStore`,
  `StickiesReader`, `NoteMapper`, `SyncClient` with outbox, menu bar status, backups.
- `scripts/mac/*` (preflight, signing identity, build, install, update, uninstall), the
  `PermissionDoctor` and CLI mode (`doctor`/`status --json`).
- First draft of `docs/setup/LLM_SETUP.md` covering server and Mac installation, tried with an AI
  assistant.

**Exit:** typing in Stickies produces encrypted blobs within 2 seconds. A DB dump contains no
plaintext (automated check: grep the dump for note text). Quitting and relaunching the agent
catches up on changes made in Stickies while it was off.

*Done (2026-12-21), with a temporary Stickies folder: `e2e/phase2.sh` runs the real server and
agent; an edit becomes a server blob in ~180 ms; no note text in the database files; edits and new
notes made while the agent was quit catch up; a second device (TS crypto + JS Automerge) decrypts
the log each time. A first real install (local server, real Stickies) found and fixed a crash on
launch in release builds, the launchd/Full Disk Access problem (§4.1) and update.sh's login-item
re-registration; it settles Phase 0 spike 6. Still to measure: the keystroke-to-save delay. Notes: the device key
lives in the Secure Enclave (ADR 0004); Automerge 3 JS returns scalar strings as `ImmutableString`
objects, so the PWA must convert them (`String(x)`) before using them as keys.*

### Phase 3: PWA, read-only

- Install guide, E2EE pairing (QR and code), passkeys with PRF envelope, recovery-key unlock.
- IndexedDB store, pager, overview grid, live updates, offline mode, "Mac offline" banner.

**Exit:** a second user on the same server pairs their own phone and sees only their own notes.
The phone survives a force-quit without re-pairing, and after its storage is wiped it recovers
with a passkey or the recovery key.

*Done (2026-12-21) in headless Chromium: `e2e/phase3.ts` runs the real server (serving the
built PWA), real Mac agents for two users and a browser per phone with a virtual PRF passkey,
and checks each exit criterion plus live edits and sign-out wiping local data. Deviations:
- No pending device sessions: the phone polls with a claim token and gets its device and session
  only once the Mac approves.
- The Mac's pairing window shows a QR code and a typed code at once, each with its own secret.
- Notes are rendered as formatted text without ProseMirror; the editor comes with Phase 4.
- Automerge-repo isn't used: the phone keeps docs in IndexedDB itself.
- The service worker is hand-written (no Workbox).
- The PWA pre-compresses its files at server start, since Heroku's router doesn't compress.
Still to do on a real iPhone (Phase 0 spike 5): install, IndexedDB and non-extractable key
persistence, passkey PRF in standalone mode, camera QR scanning, reconnect after suspension.*

### Phase 4: Two-way editing

- PWA ProseMirror editor and toolbar.
- Mac: `StickiesWriter` AX path, forked-heads write-back, idle deferral, file-write fallback,
  dry-run mode.

**Exit:** concurrent typing on both devices converges. Phone edits made while the Mac agent is
quit appear in Stickies when it relaunches, and Mac edits made in the meantime are preserved
(three-way merge).

*Done (2026-12-22) against a temporary Stickies folder: `e2e/phase4.ts` runs the real server, a
real Mac agent with a simulated Stickies app and a headless phone, and checks phone → file,
file → open editor, concurrent typing converging, bold from the phone, nothing written while
Stickies runs, and edits on both sides while the agent was quit. Deviations:
- The bridge is three-way against `FileBase`, what the file holds at `bridgeHeads`, not just the
  doc at those heads. That keeps the Mac's own writes from coming back as edits, and keeps phone
  formatting that a text-only Accessibility write couldn't carry.
- The editor is our own ProseMirror binding, not `@automerge/prosemirror`: that library stores
  paragraphs as block markers, while the Mac keeps plain text with "\n". The editor can't format
  a line break, so a line break's formatting is left as the doc has it.
- While editing, the toolbar carries ‹ › and Done, since the keyboard covers the pager.
- The phone no longer clears its notes when the server's log is reset; it keeps them and its
  unsent edits, and reads the log again.
- Not yet: the phone showing formatting as "pending on Mac", and notes with attachments are only
  edited through Accessibility (file writes skip them).
Still to do on a real Mac (ADR 0002 follow-ups): Accessibility edits into the real Stickies, the
idle quit → write → relaunch cycle, and the save delay for real keystrokes.*

### Phase 5: Lifecycle, key management and hardening

- Create, delete and recolor from the phone, Recently Deleted, bulk-delete guard, purge.
- Revocation and **key rotation**, recovery-key regeneration, `logId` reset handling, client-side
  export.
- Admin screens in the PWA, and the PWA integrity check in the Mac agent.
- Offline torture tests, an independent crypto and security review (at least `/security-review`
  plus an outside reviewer for the crypto spec and pairing protocol), dependency audit.
- Docs: finished `LLM_SETUP.md` and `SETUP.md` (generated from the same steps), self-hosting,
  inviting users, iPhone install with screenshots, recovery-key FAQ, the security model ("what
  your admin can and can't see"), troubleshooting.
- Release pipelines: signed git tags, GHCR image, PWA hash manifest, release notes flagging when
  the server and Mac agent must be updated together.

**Exit:** v1.0.0. On a fresh macOS user account, an AI assistant following `LLM_SETUP.md` takes a
new user from nothing (or an invite) to synced in under 30 minutes. The human is involved only at
the marked checkpoints, and no secret ever appears in the assistant's transcript.

### Phase 6: After v1 (backlog)

Sharing a note with another user (per-doc keys wrapped to their device keys, building on the
`epoch`/`v` envelope fields), several Macs per account, Web Push (VAPID; notifications with no
content), iPad and desktop layouts, encrypted image sync, client-side search.

---

## 13. Testing strategy

| Layer | Approach |
|---|---|
| Crypto | Shared vectors in `fixtures/crypto` that both Swift and TS must reproduce exactly. Tests that tampering with the AAD, nonce, epoch or doc ID makes decryption fail. Pairing-protocol tests with a simulated malicious server (swapped keys, replayed envelopes, guessed IDs). |
| Bridge three-way merge | Scenario tests: the agent is down, then phone edits plus Stickies edits on the same note → both kept; delete vs. edit; notes created on both sides; the bulk-delete guard. |
| `NoteMapper` ↔ PWA schema | Golden RTFD fixtures → marks JSON (Swift), and JSON ↔ ProseMirror round-trip (TS). |
| Sync convergence | Property-based tests (`fast-check`): N clients, random edits, partitions, duplicate or reordered blobs, compaction mid-stream → all docs equal. |
| Server | vitest against real SQLite, and again against Postgres (CI service): multi-user isolation matrix, concurrent-request races, quotas, invites, roles, passkeys (virtual authenticator), token rotation, Origin checks, rate limits. A "no plaintext ever logged" test. |
| PWA | Vitest for logic, Playwright (WebKit) for flows, plus a manual checklist on a real iPhone before each release. |
| Mac agent | Unit tests. A local-only end-to-end harness that drives the real Stickies through AX. A LaunchAgent crash/quit/relaunch checklist. |
| Build and setup scripts | CI on a macOS runner: preflight → create a throwaway signing identity in a temporary keychain → build → `codesign --verify` and a designated-requirement check → install into a temporary home → `doctor --json`. Running each script twice must be a no-op (idempotency). |
| LLM guide | CI lint: every step's commands, flags, error codes and step IDs resolve, and `SETUP.md` matches the YAML. Before each release, a guide trial with an AI assistant on a fresh macOS user, with the transcript checked for leaked secrets. |

---

## 14. Risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Home-grown crypto protocol has a flaw | Confidentiality loss | Use only standard primitives (HKDF, AES-GCM, ECDH, HMAC) from platform libraries; written spec; test vectors; outside review before v1 |
| User loses all devices and the recovery key | Permanent data loss (by design) | Recovery key strongly encouraged (warning + persistent reminder), passkey PRF and other active devices as other paths, export |
| Malicious server serves modified PWA JavaScript | Phone-side end-to-end encryption bypassed | PWA hash verification from the Mac, clear trust docs, self-hosting encouraged |
| Bridge reverts phone edits after downtime | Data loss | Forked-heads three-way merge, dedicated scenario tests, backups, Recently Deleted |
| AX writes to Stickies are unreliable | Mac write path fails | Phase 0 gate (ADR 0002): text through AX works in the background; formatting, color and delete go through the closed-Stickies queue |
| A file is written while Stickies runs (confirmed to break the note, ADR 0002) | That note silently stops syncing | Hard check for a running Stickies before every file write; backups; `PermissionDoctor` flags notes whose file stops changing while AX text changes |
| macOS changes the Stickies format | Sync breaks | Version detection, fail closed (read-only), backups, fixtures per macOS version |
| Passkey PRF not available on a user's iOS version | Re-unlocking needs the Mac or recovery key | Graceful fallback; documented requirements |
| iOS PWA limits (eviction, no background sync, editing quirks) | Stale data or bugs | `storage.persist()`, resync on open, real-device testing |
| The server can't help debug encrypted data | Harder support | Client-side diagnostics export (metadata only), verbose client logs |
| One user fills the server | Denial of service for others | Per-user quotas and rate limits |
| Keychain items don't survive rebuilds (confirmed, ADR 0001) | Agent loses its login and keys after an update | Secret handoff in `update.sh`; fallback is sign in again plus re-pair from the phone or the recovery key; TCC grants do survive (confirmed) |
| A future macOS tightens rules for self-signed apps | Install breaks | Track macOS betas; a free Apple ID "Personal Team" signing path as a fallback; a paid Developer ID remains an option later |
| The AI assistant improvises, takes destructive steps or handles secrets | Data loss or leaked keys | Must/must-not contract; secrets only in the GUI; idempotent scripts with `--dry-run`; scripts never touch the Stickies directory; human-only checkpoints |
| A broken local Swift toolchain (orphaned files, stale tools) | Build fails in confusing ways | `preflight.sh` builds a test package, diagnoses known breakages and prints the exact human-run fix (ADR 0001) |
| Supply-chain tampering, with no notarization scan | Malicious build | Signed release tags verified by `update.sh`; pinned dependencies; reproducible build instructions |

---

## 15. Decisions made

- **Multiple users** from v1: roles, invites, quotas, strict isolation.
- **End-to-end encryption** in v1. The server is a ciphertext relay.
- **The Mac agent always runs** (LaunchAgent with KeepAlive), and changes catch up on the next
  launch through three-way merge.
- **The phone client is a PWA.**
- **No paid Apple account.** The Mac agent is built from source and signed with a local
  self-signed certificate. There are no prebuilt binaries.
- **Setup is designed for AI assistants** (`LLM_SETUP.md` + `AGENTS.md`), with secrets kept out
  of the assistant's reach.
- **Every account requires a Mac.** Accounts are created and their keys initialized only from the
  Mac agent.
- **Saving the recovery key is optional**, with a strong warning and a persistent reminder.

## 16. Open questions

None at the moment. New questions will come from the Phase 0 findings (`docs/adr/`).
