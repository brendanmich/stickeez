# The Mac app

Stickeez on your Mac is a small menu-bar app. It watches Stickies, syncs your notes through your
server, and writes edits from your other devices back into Stickies. Stickies stays your editor.

## Requirements

- macOS 14 or later, Apple silicon or Intel.
- Xcode Command Line Tools: `xcode-select --install`. Full Xcode isn't needed.
- A Stickeez server, and either an invite code or an account on it.

There's no download. The app is built from source on your Mac and signed with a certificate
created just for your Mac, so macOS treats each update as the same app and keeps its permissions.
No Apple Developer account is involved. [ADR 0001](../adr/0001-free-signing-path.md) explains
why.

## Install

```sh
git clone https://github.com/brendanmich/stickeez.git && cd stickeez
scripts/mac/preflight.sh
scripts/mac/install.sh
```

- **`preflight.sh`** checks your macOS version, the Command Line Tools and Swift, and disk space,
  and builds a tiny test package to be sure. It changes nothing. If it finds a problem, it prints
  the fix.
- **`install.sh`** creates the local signing certificate (in its own keychain), builds the app,
  installs it to `~/Applications/Stickeez.app` and opens it. It doesn't need admin rights.

Every script supports `--json` and `--dry-run`. They exit with `0` (ok), `1` (failed), `2` (bad
usage) or `3` (a person needs to do something, which the message explains).

## Set up

The Stickeez window walks you through it:

1. **Server address**, such as `notes.example.com`.
2. **Create an account** with an invite code from your server admin, or **Sign in** if you
   already have one.
3. **Save your recovery key.** It's the only way back into your notes if you lose every device.
   Keep it in a password manager, or use **Save to File…**. You can skip this, but if you lose
   your Mac and have no other device, your notes can't be recovered.
4. **Full Disk Access** (required). Stickies keeps its notes in a protected folder. Choose **Open
   System Settings**, turn on Stickeez under Privacy & Security → Full Disk Access, then **Check
   Again**.
5. **Accessibility** (optional, recommended). It lets Stickeez type edits from your phone into a
   note while Stickies is open. Without it, those edits wait until Stickies is closed.
6. **Finish.** Stickeez starts at login from now on, and restarts itself if it ever crashes.

If you're signing in on a new Mac to an account that already has notes, you'll be asked for your
recovery key to unlock them.

## Using it

The menu bar icon shows how sync is going:

| Menu line | Meaning |
| --- | --- |
| Synced · 2 min ago | Everything is up to date. |
| Syncing · 3 changes to send | Sending your latest edits. |
| Offline · 3 changes to send | No connection. Edits are kept and sent when it's back. |
| Paused | You paused syncing. |
| Needs permission | Full Disk Access is off. Open **Settings…** to fix it. |
| Signed out · sign in again in Settings | The session ended. Sign in again. |

Menu items:

- **Sync Now:** check Stickies and the server right away.
- **Pause Syncing:** for an hour, until tomorrow, or until you resume.
- **Pair a Phone…:** shows a code to scan with the phone app. See [the phone app](phone.md).
- **Settings…:** your account, server, status and permissions.
- **Quit Stickeez:** stops syncing until it starts again (at the next login, or when you open
  it). Nothing is lost: it catches up when it starts.

### Edits from your phone

- **Stickies is closed:** the note's file is updated at once.
- **Stickies is open, with Accessibility on:** text is typed into the note, the way you would type
  it. Stickeez waits if you're typing in that note, or if it has changes Stickies hasn't saved yet.
- **Formatting** (bold, italic, …) can only be written while Stickies is closed. The menu then
  shows "1 change waiting for Stickies to close" and the reason. These changes are written:
  - when you quit Stickies;
  - with **Apply Now**, which quits Stickies (it saves your notes first), writes the changes and
    opens Stickies again;
  - or by itself, after 5 minutes without keyboard or mouse use.

A note with images or other attachments is never written to. Its edits from the phone stay on
the phone and the server.

### Safety rails

- **Mass deletions pause.** If many notes disappear from Stickies at once (more than 5, or more
  than half of them), Stickeez doesn't sync the deletion until you choose **Confirm Deleting N
  Notes…**.
- **Daily backups.** Stickeez keeps a copy of your Stickies folder, made on first run and then at
  most once a day, for the last 14 days, in `~/Library/Application Support/stickeez/backups/`.
- **Dry run.** `Stickeez dry-run on` makes it log what it would write into Stickies, in
  `logs/writes.log`, without writing anything. `Stickeez dry-run off` turns it back off. Both take
  effect at once.

## Command line

The app's binary doubles as a CLI:

```sh
STICKEEZ=~/Applications/Stickeez.app/Contents/MacOS/Stickeez
$STICKEEZ status            # what the running app is doing (--json for details)
$STICKEEZ doctor            # checks configuration, permissions, keychain, server, login item
$STICKEEZ dry-run [on|off]  # see "Safety rails" above
$STICKEEZ version
```

None of them print passwords, keys or note text.

## Update

```sh
cd stickeez && git pull
scripts/mac/update.sh --allow-unsigned
```

`update.sh` builds the new version alongside the installed one, then hands the keychain secrets
over to it directly, without printing them. It swaps the app and restarts it. Always update this
way: rebuilding with `build.sh` alone makes a copy that can't read the installed app's keychain
items.

Once signed release tags are published, use `scripts/mac/update.sh --ref <tag>` instead. It
checks the tag's signature before building. `--allow-unsigned` builds whatever is checked out.

## Uninstall

```sh
scripts/mac/uninstall.sh                              # removes the app; keeps sync state
scripts/mac/uninstall.sh --purge-data                 # also deletes sync state and keychain items
scripts/mac/uninstall.sh --remove-signing-identity    # also deletes the local signing certificate
```

Uninstalling never touches your Stickies notes.

## Where things are

| What | Where |
| --- | --- |
| The app | `~/Applications/Stickeez.app` |
| Sync state, logs, backups | `~/Library/Application Support/stickeez/` |
| Secrets (session, account key) | Login keychain, service `org.stickeez.agent` |
| Signing certificate | `~/Library/Keychains/stickeez-signing.keychain-db` |
| Your notes | Where Stickies keeps them. Stickeez reads them there and never moves them. |

## Troubleshooting

Run `doctor` first: `~/Applications/Stickeez.app/Contents/MacOS/Stickeez doctor`.

| Problem | Fix |
| --- | --- |
| "Needs permission", or `stickies_data_access` fails | Turn on Stickeez in System Settings → Privacy & Security → Full Disk Access. If it's already on, remove it with **−**, add `~/Applications/Stickeez.app` again with **+**, then quit and reopen Stickeez. |
| Keychain checks say "made by a different build" | The app was rebuilt without `update.sh`. Open Stickeez, sign in again and enter your recovery key. Use `update.sh` from now on. |
| `login_item` needs approval | Allow Stickeez in System Settings → General → Login Items. |
| `server_reachable` fails | Check your connection, then the server (`doctor` on the server). |
| Edits from the phone wait while Stickies is open | Turn on Accessibility for Stickeez (the menu has a **Turn On Accessibility…** button), or quit Stickies. Formatting always waits for Stickies to close. |
| "Stickeez couldn't find the note's window in Stickies" | The note may be hidden or collapsed. Show it, or quit Stickies. |
| `preflight.sh` reports a broken Swift toolchain | Follow its message. Some fixes need `sudo`, which you run yourself in Terminal. |

Still stuck? [Open an issue](https://github.com/brendanmich/stickeez/issues/new/choose) with the
output of `doctor --json` and `status --json`. Both are safe to share: they contain no secrets or
note text. Check them for your server's address and username first if you'd rather keep those
private.
