# Stickeez

Your macOS Stickies on your iPhone, end-to-end encrypted, through a server you host yourself.

Write a note in Stickies on your Mac and it shows up on your phone a moment later. Edit it on your
phone and the change lands back in Stickies. The server in between only ever sees ciphertext.

> **Status: early development.** Syncing both ways works today: pairing, passkeys, live notes, and
> editing text and formatting on either side. Creating, deleting and recoloring notes from the
> phone, key rotation and signed releases are still to come (see [Roadmap](#roadmap)). Expect
> rough edges, and keep your own backups of anything important.

## Contents

- [Features](#features)
- [How it works](#how-it-works)
- [Privacy and security](#privacy-and-security)
- [Requirements](#requirements)
- [Getting started](#getting-started)
- [Documentation](#documentation)
- [Roadmap](#roadmap)
- [FAQ](#faq)
- [Contributing](#contributing)
- [License](#license)

## Features

- **Stickies stays your editor on the Mac.** Stickeez doesn't replace it. A small menu-bar app
  watches your notes and syncs them.
- **A phone app with no app store.** The server serves a web app you add to your Home Screen.
  Swipe between your notes (one per page, in each note's own color) or see them all in a grid.
  Pull down to sync now.
- **Edits go both ways, with formatting.** Bold, italic, underline and strikethrough from the
  phone, and everything Stickies shows. With Stickies open, text is typed straight into the note.
  Formatting is applied the next time Stickies is closed, or after a few minutes away from your
  Mac.
- **Offline on either side.** Edits made while the Mac was asleep or the phone had no signal are
  merged when they reconnect. Concurrent edits are merged rather than overwritten, using
  [Automerge](https://automerge.org) CRDTs.
- **End-to-end encrypted.** Notes are encrypted on your devices with keys the server never has.
- **Self-hosted and multi-user.** One Docker container serves the sync API and the phone app.
  Each person gets their own account and keys, invited by the server admin.
- **No Apple Developer account.** The Mac app is built from source on your Mac and signed with a
  local certificate, so its permissions survive updates.
- **Careful with your notes.** It never writes over a note you're typing in. It pauses before
  syncing mass deletions. A dry-run switch logs what it would write without writing anything.
- **AI-assistant friendly setup.** [`docs/setup/LLM_SETUP.md`](docs/setup/LLM_SETUP.md) lets an
  assistant like Claude Code do the setup for you, without it ever seeing a password or key.

## How it works

```
  Mac                               Server (yours)                    iPhone
 ┌──────────────────────┐         ┌──────────────────────┐         ┌──────────────────────┐
 │ Stickies             │         │ stickeez-server      │         │ Stickeez phone app   │
 │   ▲   (files, and    │         │  · accounts, devices │         │  (web app on your    │
 │   │   Accessibility) │         │  · encrypted change  │         │   Home Screen)       │
 │   ▼                  │  HTTPS  │    log per user      │  HTTPS  │                      │
 │ Stickeez menu-bar app│◄───────►│  · serves the phone  │◄───────►│ Automerge docs,      │
 │  Automerge docs,     │   WSS   │    app               │   WSS   │ encrypted in IndexedDB│
 │  keys in Keychain    │         │ SQLite or Postgres   │         │ keys in WebCrypto    │
 └──────────────────────┘         └──────────────────────┘         └──────────────────────┘
        plaintext stays here        ciphertext only                 plaintext stays here
```

1. The **Mac app** reads each note from Stickies' own files. It turns the note into an Automerge
   document and encrypts every change before sending it.
2. The **server** keeps an ordered, encrypted change log for each user. It relays new changes
   live over a WebSocket to that user's other devices.
3. The **phone app** decrypts the changes, shows the notes and sends its own edits back the same
   way.
4. Back on the Mac, edits from the phone are merged with anything typed in Stickies meanwhile,
   then written into the note.

More detail is in [the architecture overview](docs/ARCHITECTURE.md).

## Privacy and security

- **The server can't read your notes.** Note content, titles and colors are encrypted with
  AES-256-GCM under keys derived from an account key that never leaves your devices in the
  clear. A stolen database or backup holds ciphertext only.
- **What the server does see:** usernames, how many notes and devices you have, the padded sizes
  and timing of changes, device kinds, IP addresses and user agents.
- **New devices get the key from one you already have.** You pair a phone by scanning a code on
  your Mac. A recovery key, which you can save when you set up, lets you get back in if you lose
  every device.
- **One honest caveat about the phone app.** The server serves the phone app's code, so whoever
  runs the server could serve a modified version that leaks your notes. Use a server you run
  yourself, or one run by someone you trust with your notes. The Mac app doesn't have this
  limitation.

The full threat model is in [SECURITY.md](SECURITY.md), and the cryptography is specified in
[docs/security/crypto.md](docs/security/crypto.md). To report a vulnerability, see
[SECURITY.md](SECURITY.md).

## Requirements

| Part | Needs |
| --- | --- |
| Mac app | macOS 14 or later, Apple silicon or Intel, and Xcode Command Line Tools (`xcode-select --install`). Full Xcode isn't needed. |
| Phone app | An iPhone with a recent iOS and Safari. Other modern mobile browsers work too, but the app is designed for iPhone. |
| Server | Docker, plus a domain name pointing at the machine with ports 80 and 443 open. Or Heroku. Or Node 24 behind your own HTTPS proxy. |

The phone app needs a **trusted HTTPS certificate**: Safari won't install the app or use passkeys
without one. The Docker setup gets one automatically from Let's Encrypt.

## Getting started

To have an AI coding assistant set it up, point it at
[`docs/setup/LLM_SETUP.md`](docs/setup/LLM_SETUP.md) and stay nearby for the steps that need you.

Or do it yourself in three steps:

### 1. Run a server

On a machine with a domain pointing at it:

```sh
git clone https://github.com/brendanmich/stickeez.git && cd stickeez
cp deploy/.env.example deploy/.env      # set STICKEEZ_DOMAIN=notes.example.com
docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml logs stickeez | grep setup#setup=
```

Open the one-time link from the log within an hour and create the admin account. To invite
someone else:

```sh
docker compose -f deploy/docker-compose.yml run --rm stickeez dist/cli.js user invite
```

Heroku, a bare Node install, configuration and backups are covered in
[docs/setup/server.md](docs/setup/server.md).

### 2. Install the Mac app

```sh
git clone https://github.com/brendanmich/stickeez.git && cd stickeez
scripts/mac/preflight.sh    # checks your Mac can build it; changes nothing
scripts/mac/install.sh      # builds, signs locally, installs to ~/Applications and opens it
```

In the Stickeez window, enter your server's address. Then sign in, or create an account with an
invite code. Save the recovery key, then turn on **Full Disk Access** for Stickeez when asked.
Optionally, turn on **Accessibility** too, so edits from your phone go into notes while Stickies
is open. Details are in [docs/setup/mac.md](docs/setup/mac.md).

### 3. Add the phone

On your iPhone, open your server's address in Safari and tap **Share → Add to Home Screen**. Open
Stickeez from the Home Screen and choose **Pair with your Mac**. On the Mac, choose **Pair a
Phone…** in the Stickeez menu and scan the code. Details are in
[docs/setup/phone.md](docs/setup/phone.md).

## Documentation

| For | Read |
| --- | --- |
| Running a server | [Server setup](docs/setup/server.md) · [Heroku](docs/setup/heroku.md) |
| Using the Mac app | [Mac app](docs/setup/mac.md) |
| Using the phone app | [Phone app](docs/setup/phone.md) |
| Letting an AI assistant set it up | [LLM setup guide](docs/setup/LLM_SETUP.md) |
| Security model | [SECURITY.md](SECURITY.md) · [Crypto spec](docs/security/crypto.md) |
| How it's built | [Architecture](docs/ARCHITECTURE.md) · [Implementation plan](docs/IMPLEMENTATION_PLAN.md) · [Decision records](docs/adr/) |
| Contributing | [CONTRIBUTING.md](CONTRIBUTING.md) · [Style guide](docs/STYLEGUIDE.md) |

All of it is indexed in [docs/README.md](docs/README.md).

## Roadmap

Done:

- Multi-user server with invites, passwords (Argon2id), passkeys, quotas and an admin CLI.
- End-to-end encrypted sync, with crypto that is the same, and checked against shared test
  vectors, in Swift and TypeScript.
- Mac app that syncs both ways: always running, catches up after sleep or restart, and has a
  three-way merge with Stickies.
- Phone app with pairing, offline support, live updates, editing, formatting and pull to sync.

Next, before v1.0:

- Create, delete and recolor notes from the phone, and a Recently Deleted list.
- Device revocation with key rotation, and regenerating the recovery key.
- Signed release tags, a prebuilt server image, and a check that the server's phone app matches
  the official release.
- An independent security review.

Later: sharing notes between users, several Macs per account, push notifications, iPad layouts
and encrypted image sync.

The full plan, phase by phase, is in
[docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md#12-milestones).

## FAQ

**Why not iCloud?** Stickies doesn't sync through iCloud, and there's no Stickies app for iPhone.

**Why is the Mac app built from source?** A downloaded app that isn't notarized trips
Gatekeeper, and its macOS permissions reset on every update. Building on your Mac with a local
signing certificate avoids both, with no paid Apple account.
[ADR 0001](docs/adr/0001-free-signing-path.md) has the details.

**Does it change how Stickies works?** No. Stickeez reads Stickies' files. It writes a note's file
only while Stickies is closed. While Stickies is open, it types text in through Accessibility, the
way a person would. It never writes into a note you're typing in. See
[ADR 0002](docs/adr/0002-writing-into-stickies.md).

**What if I lose my phone?** Your notes are still on your Mac. What's on the phone is protected by
the phone's own encryption and passcode. Removing a lost phone from another device, and rotating
keys so it can't read later changes, are on the roadmap (the server already supports removal).
Until then, your server admin can remove it through the admin API.

**What if I lose my Mac?** Set up the new Mac, sign in, and enter your recovery key. Without a
recovery key and with no other device, the notes on the server can't be decrypted. That's what
end-to-end encryption means.

**Can I use it without an iPhone?** The phone app is a standard web app and runs in other mobile
browsers, but it's designed and tested for iPhone.

**Can several people share one server?** Yes. Each person has their own account, keys and notes.
The admin manages accounts with invites but can't read anyone's notes.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first. It covers setting up a
development environment, the tests, and the one rule that matters most here: **never point
development builds at your real Stickies.** Please follow the [code of
conduct](CODE_OF_CONDUCT.md).

## License

[Apache License 2.0](LICENSE). Stickeez isn't affiliated with or endorsed by Apple. Stickies,
macOS and iPhone are trademarks of Apple Inc.
