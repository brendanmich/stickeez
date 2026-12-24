# Contributing to Stickeez

Thanks for helping. Bug reports, fixes, docs, testing on other Macs, and reviews of the crypto are
all welcome.

Please read this first. Stickeez handles people's private notes and writes into an app it
doesn't control, so a few rules here are stricter than usual.

- [Ground rules](#ground-rules)
- [Ways to contribute](#ways-to-contribute)
- [Set up a development environment](#set-up-a-development-environment)
- [Run a sandbox](#run-a-sandbox)
- [Tests](#tests)
- [Making a change](#making-a-change)
- [Pull requests](#pull-requests)
- [Using an AI assistant](#using-an-ai-assistant)

## Ground rules

1. **Never point development builds at your real Stickies.** Use a temporary Stickies folder (see
   [Run a sandbox](#run-a-sandbox)). Never read, copy or modify
   `~/Library/Containers/com.apple.Stickies` from code, tests or scripts other than the shipped
   reader and writer. If you test against real Stickies on purpose, use a separate macOS user
   account with notes you don't care about.
2. **No note content in logs, errors, issues or fixtures.** The app logs note IDs and outcomes,
   never text. Keep it that way. Test fixtures use made-up notes.
3. **No secrets in output.** Passwords, invite codes, recovery keys, pairing codes, tokens and keys
   must never be printed by scripts or CLI commands, or written to logs. The only exception is
   `stickeez-server`, which prints admin setup links and invite codes for the admin to pass on.
4. **The crypto spec comes first.** Changes to encryption, key derivation or pairing start as a
   change to [docs/security/crypto.md](docs/security/crypto.md), get implemented in both Swift
   and TypeScript, and come with regenerated vectors. See [Crypto changes](#crypto-changes).
5. **Security issues go privately** to the maintainers, not in a public issue. See
   [SECURITY.md](SECURITY.md).
6. Be kind. This project follows the [code of conduct](CODE_OF_CONDUCT.md).

## Ways to contribute

- **Report a bug** with the [bug report form](https://github.com/brendanmich/stickeez/issues/new/choose).
  Include your macOS and iOS versions, and the output of `Stickeez doctor --json` and
  `Stickeez status --json` (they hold no secrets or note text).
- **Test on your setup.** Different macOS versions, Intel Macs, unusual Stickies (lots of notes,
  rich formatting, attachments) and other reverse proxies all help.
- **Pick up an issue.** Ones labeled `good first issue` are a good start. Comment before starting
  on anything large, so work isn't duplicated.
- **Improve the docs.** If a step confused you, it'll confuse others.
- **Review the crypto.** An outside review of [the spec](docs/security/crypto.md) and the
  pairing protocol is a v1 requirement.

For a new feature, open an issue first to agree on the approach. Bigger design decisions are
recorded as [ADRs](docs/adr/).

## Set up a development environment

You need:

- **Node 24** and **pnpm 10.** With nvm: `nvm use` reads `.nvmrc`. Then `corepack enable` for
  pnpm.
- **For the Mac app:** macOS 14 or later with the Xcode Command Line Tools. `swift build` works
  with the Command Line Tools alone. `swift test` needs full Xcode, because the tests use Swift
  Testing.
- **For end-to-end tests:** Playwright's Chromium (`cd e2e && npx playwright install chromium`).
- **Optional:** Docker, to build the server image. Postgres 17, to run the server tests against
  Postgres.

```sh
git clone https://github.com/brendanmich/stickeez.git && cd stickeez
nvm use && corepack enable
pnpm install
pnpm build
```

If `swift test` complains about Swift Testing, point it at Xcode:
`DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer swift test`.

## Run a sandbox

A local server, a Mac agent using a temporary Stickies folder, and the phone app in your browser.
None of it touches your real notes or your installed Stickeez.

**1. The server** (terminal 1):

```sh
pnpm build                                   # builds web/dist, which the server serves
STICKEEZ_PUBLIC_URL=http://localhost:8080 STICKEEZ_DATA_DIR=/tmp/stickeez-dev/server \
  pnpm --filter @stickeez/server dev
```

It prints a setup link: open it and create an admin. Then, in another terminal, make an invite:

```sh
cd server && STICKEEZ_PUBLIC_URL=http://localhost:8080 STICKEEZ_DATA_DIR=/tmp/stickeez-dev/server \
  pnpm exec tsx --conditions=source src/cli.ts user invite
```

**2. The Mac agent** in dev mode (terminal 2). `STICKEEZ_DEV=1` keeps secrets in files instead of
your keychain. `STICKEEZ_HOME` and `STICKEEZ_STICKIES_DIR` point it at temporary folders. With a
temporary Stickies folder, the agent uses a simulated Stickies app: it never quits or types into
the real one.

```sh
cd apps/mac && swift build
export STICKEEZ_DEV=1 STICKEEZ_HOME=/tmp/stickeez-dev/home STICKEEZ_STICKIES_DIR=/tmp/stickeez-dev/stickies
mkdir -p "$STICKEEZ_STICKIES_DIR/1A2B3C4D-0000-4000-8000-000000000001.rtfd"
echo 'Hello from the sandbox' | textutil -stdin -format txt -convert rtf \
  -output "$STICKEEZ_STICKIES_DIR/1A2B3C4D-0000-4000-8000-000000000001.rtfd/TXT.rtf"
STICKEEZ_DEV_PASSWORD='sandbox-Orbit-7-lantern' .build/debug/Stickeez dev create-account \
  --server http://localhost:8080 --invite <code> --username alice
.build/debug/Stickeez dev run
```

Edit the `.rtf` files with TextEdit, or with `textutil` as above, to act as Stickies.
[`e2e/phase2.sh`](e2e/phase2.sh) shows how to write `.SavedStickiesState` for window positions
and colors.

**3. The phone app:** open `http://localhost:8080` in a browser with a phone-sized window. To pair
it, run `.build/debug/Stickeez dev pair --out /tmp/stickeez-dev/pair.json` and follow what
[`e2e/pair-phone.ts`](e2e/pair-phone.ts) does. Or sign in with the account's password and
recovery key: dev mode saves the key to `$STICKEEZ_HOME/dev-recovery-key`.

`Stickeez dev …` commands and `STICKEEZ_DEV` exist for development and CI only. Never use them on
a real installation, and the setup guide must never tell anyone to.

## Tests

| What | Command |
| --- | --- |
| Type checks (all TypeScript) | `pnpm typecheck` |
| Server, shared, crypto and phone app unit tests | `pnpm test` |
| Server tests on Postgres | `STICKEEZ_TEST_DATABASE_URL=postgres://… pnpm --filter @stickeez/server test` |
| Swift crypto | `cd packages/StickeezCrypto && swift test` |
| Stickies bridge | `cd packages/StickiesBridge && swift test` |
| Mac sync engine | `cd apps/mac && swift test` |
| End to end: Mac ↔ server, pairing | `bash e2e/phase2.sh` |
| End to end: phone (headless Chromium, two users) | `cd e2e && npx tsx --conditions=source phase3.ts` |
| End to end: editing both ways | `cd e2e && npx tsx --conditions=source phase4.ts` |

The end-to-end tests start a real server on a random port, and a real agent with temporary folders
and a simulated Stickies. They clean up after themselves. CI
([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs all of the above, plus a Docker
image smoke test.

Add tests with your change. Bugs get a test that fails without the fix. Interface changes that
involve gestures, timing or sync get an end-to-end check.

## Making a change

### Where things are

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) maps the code. In short: `apps/mac` and
`packages/StickiesBridge` are the Mac side, `server/` is the server, `web/` is the phone app, and
`packages/shared` and `packages/crypto` are shared by the server and the phone app.

### Code style

- Match the code around you: naming, comment density and idiom. Comments explain *why*, and refer
  to the plan or an ADR (`plan §4.4`, `ADR 0002`) when that's where the reasoning lives.
- TypeScript: strict mode, ES modules, no `any` without a reason. `pnpm typecheck` must pass.
- Swift: Swift 6 concurrency (actors, `Sendable`). No force-unwraps on data from disk or the
  network.
- Keep dependencies few. A new one needs a reason in the pull request, and its lockfile change
  (`pnpm-lock.yaml`, `Package.resolved`).

### Interface text

Everything people see (the Mac app, the phone app, server messages, CLI output and docs) follows
[docs/STYLEGUIDE.md](docs/STYLEGUIDE.md). Briefly:

- sentence case (title case only for macOS menus, buttons and window titles);
- errors say what happened, then what to do;
- the words in the style guide's table ("pair", "recovery key", "sign in");
- no exclamation marks.

### Crypto changes

1. Update [docs/security/crypto.md](docs/security/crypto.md) first, and bump the version if the
   format changes.
2. Implement the change in both `packages/crypto` (TypeScript) and `packages/StickeezCrypto`
   (Swift).
3. Regenerate the vectors with `pnpm --filter @stickeez/crypto vectors`, only when the spec
   changes. Both test suites must reproduce them exactly.
4. Explain the change in the pull request, including what an attacker with the server's database
   could do before and after.

### Writing into Stickies

Changes to how Stickeez writes into Stickies (`WriteBack.swift`, `Writer.swift`,
`AXWriter.swift`) need extra care. Read [ADR 0002](docs/adr/0002-writing-into-stickies.md) and
keep its rules:

- write files only while Stickies is closed;
- never type into a note the person is typing in, or one with unsaved changes;
- never write a note with attachments;
- log IDs and outcomes only.

Test with dry run (`Stickeez dry-run on`) and a separate macOS user before trying anything on
notes you care about.

### Decisions

A change that alters the design described in the plan (a new dependency on a macOS behavior, a
protocol change, a new trust assumption) gets a short ADR in `docs/adr/`. Use the existing ones
as a template: context, what was tested, the decision and its consequences.

## Pull requests

- **One change per pull request**, with a description of what and why, and how you tested it.
- **Commit messages:** a short summary line in the imperative or descriptive form, prefixed with
  the area when it helps (`Mac:`, `Phone:`, `Server:`). Then a body explaining why. Look at
  `git log` for examples.
- **All checks pass:** `pnpm typecheck`, `pnpm test`, the Swift tests, and the end-to-end tests
  that cover what you changed.
- **Docs updated:** setup guides, the style guide, and the plan, if behavior changed.
- **Protocol or storage changes** say whether the server and the Mac app must be updated together,
  and what happens to existing data.

A maintainer reviews every pull request. Expect questions, especially on anything touching
crypto, auth or writing into Stickies.

By contributing, you agree that your contributions are licensed under the
[Apache License 2.0](LICENSE), the same as the project.

## Using an AI assistant

AI coding assistants are welcome. [AGENTS.md](AGENTS.md) (also read as `CLAUDE.md`) points them at
the plan, the ADRs, the crypto spec and the style guide. The ground rules apply to them too:
- no real Stickies;
- no secrets in transcripts;
- the setup guide for end users ([docs/setup/LLM_SETUP.md](docs/setup/LLM_SETUP.md)) is
  separate, and must never use dev mode.

Review what an assistant writes as carefully as your own code. You're responsible for it.
