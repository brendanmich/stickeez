# The phone app

The phone app is served by your Stickeez server, so there's nothing to get from the App Store. You
add it to your Home Screen from Safari, and from then on it opens like any other app, works
offline, and stays in sync with your Mac.

## Install

1. On your iPhone, open your server's address (such as `https://notes.example.com`) in
   **Safari**.
2. Tap **Share → Add to Home Screen**, then **Add**.
3. Open **Stickeez** from the Home Screen. Set it up there, not in the Safari tab: iOS keeps the
   Home Screen app's data separate from Safari's.

## Connect it to your account

Your notes are encrypted with a key that only your devices have, so a new phone needs that key
from a device you already have, or from your recovery key.

### Pair with your Mac (recommended)

1. On the phone, choose **Pair with your Mac**.
2. On the Mac, choose **Pair a Phone…** in the Stickeez menu.
3. Scan the code on the Mac with the phone, or type the 16-character code.
4. Keep the Pair a Phone window open until the phone shows your notes.

The key goes from the Mac to the phone encrypted. The server relays it but can't read it.
**Never share the pairing code**: whoever enters it first gets the key to your notes. It works
once and expires after 10 minutes.

### Sign in

Choose **Sign in** and enter your username and password. To unlock your notes, use a passkey
added earlier, or enter your recovery key.

### Add a passkey

After pairing, the app offers to add a passkey. A passkey signs you in with Face ID or Touch ID
and also unlocks your notes, so you won't need your password or recovery key on this phone again.
It's stored in your iCloud Keychain.

Passkeys belong to your server's domain. If the server's address changes, you'll need to add a new
one.

## Using it

- **Swipe** left and right to move between notes, one per page, in each note's own color, in the
  same order as on your Mac.
- **▦** shows all your notes in a grid. Tap one to open it.
- **Tap a note to edit it.** A toolbar above the keyboard has **B**, **I**, **U** and **S** (bold,
  italic, underline, strikethrough), **‹ ›** to move between notes, and **Done**.
- **Pull down** at the top of a note or the grid to sync now.
- The dot next to the title shows the sync status: green for Synced, amber for Syncing… or
  Connecting…, and grey for Offline.

Edits are saved on the phone as you type and sent a moment later. With no connection they wait,
and go out when the phone is back online. If your Mac has been offline for a while, a banner says
so: you're seeing your notes as of when it was last online.

Edits made on the phone appear in Stickies on your Mac. Text goes in straight away when Stickies
is closed, or when it's open and Stickeez has Accessibility. Formatting waits for Stickies to
close. See [the Mac app](mac.md#edits-from-your-phone).

Not on the phone yet: creating, deleting and recoloring notes, and images. Images in a note show
as placeholders.

## Settings

- **Devices** lists your Mac and phones and when each was last online.
- **Sign out…** removes this phone from your account and deletes your notes and keys from it.
  Your Mac keeps everything.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| No **Add to Home Screen**, or the app opens in Safari | Use Safari, not another browser. The server needs a trusted HTTPS certificate. |
| "This pairing code was already used or has expired" | Choose **Pair a Phone…** on the Mac again for a new code. |
| Stuck on "Waiting for your Mac to confirm" | Keep the Pair a Phone window open on the Mac, and check that the Mac is online. |
| "This phone was signed out" | The session ended. Sign in again: your notes are still on the phone. |
| Notes don't update | Pull down to sync. Check the status dot, and that the Mac is online (Synced in its menu). |
| Passkey sign-in isn't offered | The passkey was made for a different server address, or iCloud Keychain is off. Sign in with your password. |
