# Stickeez setup guide for AI assistants

**Audience:** an AI coding assistant (Claude Code, Codex, Cursor, …) setting up Stickeez for a
human who is present. Follow this guide exactly, in order. **Status: draft, before v1.0.** It
covers the server, the Mac app and the phone app. The same steps for people are in
[server.md](server.md), [mac.md](mac.md) and [phone.md](phone.md).

## 0. Contract

You **must**:

- Run commands only from this guide, and prefer their `--json` output. Every script in
  `scripts/mac/` is idempotent, supports `--dry-run`, and uses these exit codes:
  `0` ok · `1` failed · `2` bad usage · `3` needs the human.
- On exit code `3`, stop and pass the script's message to the human, word for word.
- Verify each step with the command it lists before moving on.
- Tell the human what you are about to do before each step that changes their Mac.

You **must not**:

- Ask the human for, read, store, log or repeat any **password, invite code, recovery key,
  pairing code or token**. They are typed only into the Stickeez window or the browser. If one
  appears in a command's output, don't repeat it.
  - The exceptions: the admin setup link and invite codes that `stickeez-server` prints. You
    pass those to the human once, because the human needs them to continue.
- Read, copy, modify or delete anything in `~/Library/Containers/com.apple.Stickies`.
- Disable SIP or Gatekeeper, run `tccutil`, or edit the TCC database.
- Use `sudo`, except in steps marked **[sudo]**. Those the human runs in their own Terminal,
  because your shell can't answer a password prompt.
- Use the `Stickeez dev …` commands or set `STICKEEZ_DEV`. They exist for automated tests only.

## 1. Decide what to set up

Ask the human, in one message:

1. Do you already have a Stickeez server (an address like `notes.example.com`) and an invite
   code, or a username and password? → If yes, skip to **§3**.
2. If not, where should the server run?
   - **(a)** a machine with a domain name pointing at it and ports 80 and 443 open;
   - **(b)** a machine on Tailscale;
   - **(c)** Heroku.

   **(a)** is §2 and **(c)** is [`heroku.md`](heroku.md); **(b)** isn't covered by this draft.
   For Heroku, follow `heroku.md` step by step, and never print `DATABASE_URL`: it contains the
   database password. Pass it only inside a command, as `heroku.md` does.

## 2. Server (option a: Docker + Caddy)

On the server machine, in a checkout of this repository:

1. Check that Docker is available: `docker compose version`.
2. Create the settings file:
   `cp deploy/.env.example deploy/.env`.
   Ask the human for the domain, which isn't a secret, and set `STICKEEZ_DOMAIN` in
   `deploy/.env`.
3. Confirm DNS: `dig +short <domain>` must print this machine's public IP. If it doesn't, tell
   the human to create an A/AAAA record and wait.
4. Start the server:
   `docker compose -f deploy/docker-compose.yml up -d --build`.
5. Verify:
   `docker compose -f deploy/docker-compose.yml run --rm stickeez dist/cli.js doctor --json`.
   - Every check except `admin_exists` must be `ok`.
   - If `public_url_reachable` fails, Caddy may still be getting its certificate. Wait 30 s and
     retry 3 times before troubleshooting.
6. **HUMAN checkpoint: create the admin account.**
   - Run `docker compose -f deploy/docker-compose.yml logs stickeez | grep -o 'https://[^ ]*/setup#setup=[^ ]*' | tail -1`.
   - Give the link to the human: *"Open this link in your browser within an hour, then pick your
     admin username and a password (12+ characters). Tell me when it's done."*
   - Afterwards, `doctor --json` must show `admin_exists: ok`.
7. **For each additional person:**
   - Run `docker compose -f deploy/docker-compose.yml run --rm stickeez dist/cli.js user invite`.
   - Give the code to the human to pass on. It's single-use and expires in 7 days.

The admin uses their own account from the Mac app (§3), with **Sign in** instead of an invite.

## 3. Mac app

Requirements: macOS 14 or later. No Apple Developer account is needed.

1. Run `scripts/mac/preflight.sh --json`.
   - Exit `3` with "Install the Command Line Tools": tell the human *"Run `xcode-select --install`
     and click Install. Tell me when it finishes."* Then re-run preflight.
   - Exit `3` with a `sudo mv` command **[sudo]**: give the human that exact command to run in
     their own Terminal. Then re-run preflight.
2. Run `scripts/mac/install.sh --json`. It creates the local signing identity, builds the app,
   installs it to `~/Applications/Stickeez.app` and opens it. Expect exit `3`, which means the
   human continues in the app.
3. **HUMAN checkpoint: sign in.** Tell the human:
   > In the Stickeez window: enter the server address; choose **Create an account** (with your
   > invite code) or **Sign in**; then **save the recovery key** in your password manager (you can
   > skip this, but without it a lost Mac can mean lost notes); then turn on **Full Disk Access**
   > for Stickeez when asked, and click **Finish**. Tell me when you see "Synced".
   > Optional: also turn on **Accessibility** for Stickeez (same window), so edits from your phone
   > appear in notes while Stickies is open; without it they wait until Stickies is closed.
4. Verify: `~/Applications/Stickeez.app/Contents/MacOS/Stickeez doctor --json`. Everything must be
   `ok`. Fix any failures with the table below.
5. **Acceptance check:**
   - Ask the human to type a word into any sticky.
   - Run `~/Applications/Stickeez.app/Contents/MacOS/Stickeez status --json` until `lastPushedAt`
     changes (within a few seconds).
   - Don't ask what the word was.

### 3b. Phone (optional)

The phone app is served by the server itself; there is nothing to install from an app store.
Nothing here runs on this computer: guide the human, don't type codes for them.

**HUMAN checkpoint: pair the phone.** Tell the human:
> On your iPhone, open your server's address in **Safari**, tap **Share → Add to Home Screen**,
> then open **Stickeez** from the Home Screen (not from Safari). Choose **Pair with your Mac**. On
> the Mac, choose **Pair a Phone…** in the Stickeez menu bar, and scan the code with the phone (or
> type the 16-character code). Then offer to add a passkey. Tell me when you see your notes.

Never ask for the pairing code; it gives the key to the notes to whoever enters it first.

## 4. If something fails

| Check or message | Meaning | Fix |
|---|---|---|
| `stickies_data_access` not ok | No Full Disk Access | Human: System Settings → Privacy & Security → Full Disk Access → turn on Stickeez. If it's already on, remove it with **−**, add `~/Applications/Stickeez.app` again with **+**, then quit and reopen Stickeez. |
| `keychain_*`: "made by a different build" | The app was rebuilt without `update.sh` | Human: open Stickeez → sign in again, and enter the recovery key. Use `update.sh` for future updates. |
| `login_item`: needs approval | macOS wants confirmation | Human: System Settings → General → Login Items → allow Stickeez. |
| `server_reachable` fails | Network, DNS or the server is down | Check from the server machine with `doctor --json` (§2.5). |
| `status` state `signedOut` | The session was revoked or expired | Human: open Stickeez → sign in again. |
| `status` `pendingBulkDeletion` > 0 | Many notes vanished at once, so syncing deletions was paused | Ask the human whether they deleted them on purpose. If yes, they choose **Confirm deleting…** in the Stickeez menu. |
| preflight `test_build` failed | Broken Swift toolchain | Follow preflight's message. **[sudo]** fixes are run by the human. |

## 5. Maintenance

- **Update the Mac app:** `scripts/mac/update.sh --ref <release tag> --json`. It verifies the tag's
  signature and keeps the keychain secrets. Until signed release tags are published, ask the human
  before using `git pull && scripts/mac/update.sh --allow-unsigned --json` instead: it builds
  whatever is checked out, unverified. Never rebuild with `build.sh` alone for an installed app.
- **Update the server:** `git pull && docker compose -f deploy/docker-compose.yml up -d --build`.
- **Back up the server:**
  `docker compose -f deploy/docker-compose.yml run --rm -v "$PWD/backups:/backups" stickeez dist/cli.js backup /backups/stickeez-$(date +%F).db`.
  It contains ciphertext only.
- **Uninstall the Mac app:** `scripts/mac/uninstall.sh --json`. It never touches Stickies notes.
