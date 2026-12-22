# Stickeez style guide

One voice and one look for everything a person sees: the Mac app, the phone app, the server's setup
page, server error messages, command-line output and these docs. When a screen and this guide
disagree, fix the screen (or change the guide on purpose).

## Voice

- **Plain and calm.** Short sentences, everyday words. Say what happened and what to do next.
- **Talk to the person** ("your notes", "your Mac"). Stickeez speaks as the app, not as "we".
- **No blame, no drama.** No exclamation marks, no "please", no "oops", no "Error:" prefixes.
- **Be exact about privacy.** Say what the server can't see only when it's true and it matters
  here. Never promise more than the crypto spec does.

## Words

| Use | Not | Notes |
| --- | --- | --- |
| Stickeez | stickeez, StickEez | The product, always with a capital S in prose. Lowercase only in identifiers, paths and commands. |
| Stickies | stickies | Apple's app. |
| note, notes | sticky, stickie, sticker | What Stickies holds. |
| the Mac app, Stickeez on your Mac | agent, client | "agent" is fine in developer docs. |
| the phone app, Stickeez on your phone | PWA, web app | "PWA" is fine in developer docs. |
| server | backend, cloud, instance | |
| admin, your server admin | administrator, operator | |
| sign in, sign out, signed out | log in, login, logout | "login item" is macOS's own term and stays. |
| set up (verb), setup (noun) | setup (verb) | "Set up your Mac", "Finish setup". |
| pair, pairing code | link, connect, enroll | "Pair a Phone…" on the Mac; "Pair with your Mac" on the phone. |
| recovery key | backup key, master key | |
| passkey | Face ID login, WebAuthn | |
| invite code | invitation, token | |
| setup link, reset link | magic link, token URL | Both are one-time links. |
| device | client | "this Mac", "this phone". |
| remove (a device) | revoke, delete | "revoke" stays in code and the API. |
| Home Screen, System Settings, Full Disk Access, Privacy & Security | home screen, System Preferences | Apple's own capitalization. |
| end-to-end encrypted | E2EE, fully encrypted | |

## Capitalization and punctuation

- **Sentence case** for headings, buttons, labels and links everywhere,
  **except macOS menu items, buttons and window titles**. Those use title case, as the macOS
  guidelines require ("Pair a Phone…", "Sync Now", "Get a New Code").
- **Messages are full sentences** and end with a period. Labels, buttons and status words don't.
- **Ellipsis (…, one character)** for actions that need more input before they act ("Sign out…",
  "Save to File…") and for things in progress ("Connecting…"). Never three dots.
- **Straight quotes and apostrophes** (`'` and `"`) in every string, so text is easy to search.
- **→** for a path through menus: System Settings → Privacy & Security → Full Disk Access.
- **·** (middle dot, with spaces) to join parts of a status line: "Synced · 2 min ago".
- No em dashes in interface text; use two sentences or a colon.
- **Contractions are fine** (can't, don't, isn't). Use **Couldn't** for failures: "Couldn't reach the server."
- **Counts agree with their noun**: "1 note", "2 notes". Never "1 notes" or "note(s)".
- **Times**: "just now", "5 min ago", "3 hr ago", "2 days ago"; clock times in the person's locale.

## Messages

**Errors** say what happened, then what to do, in that order:

> Couldn't reach the server. Check your connection and try again.
> That recovery key doesn't unlock this account.
> This pairing code was already used or has expired. Get a new one on your Mac.

- Name the place to act when it isn't here: "on your Mac", "in Settings", "ask your server admin".
- No status codes or exception text unless there's nothing better, and then after the sentence:
  "Something went wrong (HTTP 502). Try again."
- **Server messages** reach people through the apps, so they follow this guide too.

**Confirmations** for anything that deletes data name what goes and what stays:

> Signing out removes this phone from your account and deletes your notes and keys from it. Your Mac keeps everything.

The confirming button repeats the action ("Sign out and delete from this phone"), never "OK".

## Sync status

The same words on every device:

| State | Label | Mac menu line |
| --- | --- | --- |
| live | Synced | Synced · 2 min ago, or Syncing · 3 changes to send |
| catchingUp | Syncing… | Syncing… |
| connecting | Connecting… | Connecting… |
| offline | Offline | Offline · 3 changes to send |
| paused | Paused | Paused |
| signedOut | Signed out | Signed out · sign in again in Settings |
| needsPermissions | Needs permission | Needs permission |

## Look

The icon (`apps/mac/Resources/icon-source.png`) is a stack of Stickies-colored notes, yellow in
front, on a light ground. The interface stays quiet around the notes, which bring the color: warm
paper for the page, and blue only for the one thing to do next. To change the icon, replace that
file and run `apps/mac/Resources/make-icon.sh`.

### Color tokens (web)

The phone app (`web/src/styles.css`) and the setup page (`server/static/setup.css`) define the same
tokens in `:root`; a server test keeps the two copies identical.

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--bg` | `#f4f1ea` | `#1b1a18` | Page background |
| `--surface` | `#fffdf8` | `#262420` | Cards, inputs, secondary buttons |
| `--text` | `#1f1d1a` | `#ece8e1` | Body text |
| `--muted` | `#6d6860` | `#a19b91` | Secondary text, hints |
| `--line` | `#d9d3c7` | `#3a3732` | Borders, dividers |
| `--accent` | `#2667e0` | `#6b9ff8` | Primary buttons, links, focus |
| `--on-accent` | `#ffffff` | `#0d1a33` | Text on `--accent` |
| `--danger` | `#c23a2b` | `#ff8a7a` | Error text, destructive buttons |
| `--on-danger` | `#ffffff` | `#2a0d08` | Text on `--danger` |
| `--success` | `#2f9e55` | `#4cc475` | "Synced" dot, success marks |
| `--warning` | `#e3a21a` | `#e3a21a` | "Syncing" and "Connecting" dot |
| `--notice-bg` | `#fff1c2` | `#3d3216` | Notice banners |
| `--notice-text` | `#5b4500` | `#f3d98b` | Text on notice banners |
| `--paper` | `#fde57a` | `#fde57a` | Brand yellow: the theme color |

Every text and background pair meets WCAG AA (4.5:1). Note colors come from Stickies itself and are
shown as they are, with dark text, in both modes.

### Type, shape and spacing (web)

- System font (`-apple-system, system-ui`), 16px base, line height 1.45. Headings: 1.6rem, then 1.1rem.
- Notes use Stickies' own font stack (`--note-font`).
- Codes and keys use `ui-monospace` with slight letter spacing.
- Radius: `--radius` 12px for buttons and inputs, `--radius-lg` 16px for cards and the camera view.
- Spacing steps: 4, 8, 12, 16, 24px. Content is at most 30rem wide; touch targets are at least 44px.
- One primary (filled `--accent`) button per screen. Others are outlined; "Back" and side actions are links.

### Mac

The Mac app uses system controls, fonts and colors so it looks at home and follows the person's
accent color and appearance. Window content has 24pt padding; titles are `.title2.bold()`.
Status colors use the system's: red for errors, orange for warnings, green for success.

## Checklist for a new screen or message

1. Words from the table above; sentence case (title case only in macOS menus, buttons, window titles).
2. Errors say what happened and what to do; sentences end with a period.
3. Colors from the tokens, never a new hex value; check dark mode.
4. One primary action; destructive actions confirm and say what is deleted and what stays.
