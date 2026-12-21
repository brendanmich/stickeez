# ADR 0002: Writing into Stickies

- **Status:** Accepted (Phase 0, spikes 1–2)
- **Date:** 2026-12-20
- **Spike code:** `spikes/stickies/`
- **Tested on:** macOS 26.6.2 (25G83), Apple Silicon, Command Line Tools 26.6

## Context

The plan (§4.4) relied on two write paths. While Stickies runs, edits go in through the
Accessibility (AX) API: ranged text replaces, plus menu items for formatting, color, new note and
close. While it isn't running, edits are written directly to the files. We needed to know which
of these work from a **background** agent that must not steal focus, and what happens if a file
is written while Stickies is running.

## Method

`StickiesProbe` is a self-signed app (ADR 0001) launched with `open -n`. It only touches a
throwaway note whose text starts with a random `STICKEEZ-SPIKE-<hex>` marker, never records the
text of other notes, and the Stickies directory was backed up first
(`~/stickeez-spike-backups/`). Phase 1 created the note and tested edits; phase 2 re-tested on
the same note; `--inspect` read the dialog that appeared. Phase 3 (`--phase3`) tested the
closed-Stickies path on a fresh note. The terminal stayed frontmost
throughout, as a background agent's would.

## Findings

| # | Question | Result |
|---|---|---|
| 1 | Can a background agent create a note? | **Yes.** Pressing *File → New Note* with `AXPress` works without activating Stickies. Setting `AXValue` on the new note's text area worked, and Stickies saved it **1969 ms** later. The frontmost app didn't change. |
| 2 | Can it edit text in the background? | **Yes.** Setting `AXSelectedTextRange` and then `AXSelectedText` replaced exactly that range, with no focus change. Stickies saved **2024 ms** and **2026 ms** later. Stickies seems to autosave about 2 s after a change. |
| 3 | Can it apply formatting in the background? | **No.** Pressing *Font → Bold* returned success, but nothing changed and nothing was saved. The Font menu acts on the key window's first responder, and a background app has none. |
| 4 | Can a background agent bring Stickies to the front? | **No** on macOS 26. `NSRunningApplication.activate()` is refused for apps that aren't frontmost. Setting `kAXFrontmostAttribute = true` on Stickies returned success, but the terminal stayed frontmost. So **every menu action that needs a focused note is out of reach**: formatting, and probably color and close. |
| 5 | Can windows be matched to note UUIDs? | **Yes.** Matching AX window frames against `.SavedStickiesState` (after flipping Cocoa coordinates) matched **5 of 5** windows, each to a distinct UUID. |
| 6 | What happens if a note's file is written while Stickies runs? | **The note breaks.** The window didn't show the external text. At its next autosave, Stickies showed a sheet: *"could not be autosaved. The file has been changed by another application."* (Save Anyway / Save As… / Revert). After the user clicked **Revert**, the window still showed the old text, and **Stickies never saved that note again**: three more AX edits over about 11 minutes produced no file writes. The note's close button (pressed through AX) did nothing. The user had to delete it by hand. |
| 7 | Is `.SavedStickiesState` up to date? | **Not always.** It was rewritten about 36 s after a note was created, but **not** after the note was deleted: hours later it still listed the deleted UUID. The `.rtfd` folders are the source of truth for which notes exist; the state file only supplies frame, color and window flags. |
| 8 | Does the "access data from other apps" consent survive rebuilds? | **Not reliably.** This corrects ADR 0001, finding 8. The first `StickiesProbe` build (a new bundle ID) read the container with no prompt at all. Its first rebuild was prompted again, and so was a later rebuild, even after the user had clicked Allow. |

| 9 | Are files written while Stickies is closed picked up on relaunch? | **Yes.** With Stickies quit, the probe wrote `<uuid>.rtfd/TXT.rtf` (made with `NSAttributedString.fileWrapper(from:…, .rtfd)`, holding a bold run) and appended a `.SavedStickiesState` entry (a copy of an existing entry with a new UUID and frame). After relaunch the note was shown at that frame, and AX reported `Helvetica-Bold` for the bold run. Repeated on two runs. |
| 10 | Can Stickies be quit and relaunched without disturbing the user? | **Yes.** `NSRunningApplication.terminate()` quit an idle Stickies in **50 ms**. `NSWorkspace.openApplication` with `activates = false` relaunched it in about **1.6 s**; all windows came back and the terminal **stayed frontmost**. No real note's file changed across a quit or a relaunch (checked by hash). (Probe note: `isTerminated` and `runningApplications` only update on the main run loop, so the agent must not block it, or must check the PID with `kill(pid, 0)`.) |
| 11 | Does a background ranged replace keep neighbouring formatting? | **Yes.** Replacing text right after the bold run, right before it and inside it, and inserting at its end, all kept the runs exactly: the inserted text took the formatting of the run it joined (`BOLDWORD` → `BOLDXYZ!`, still bold), and plain text stayed plain. Each edit was saved 2024–2068 ms later, both in the file and as seen through AX. |
| 12 | Can a background agent delete a healthy note with its close button? | **No.** `AXPress` on a healthy note's close button returned success, but no dialog appeared and neither the window nor the file went away. Seen on two runs. |
| 13 | Does a closed-path delete work? | **Yes.** With Stickies quit, removing the `.rtfd` folder and its state entry, then relaunching, left no window, no file and no state entry. Stickies also prunes a stale state entry on its own the next time it quits. |

Not tested yet:

- how long Stickies takes to save after real keystrokes (AX edits save after about 2 s);
- how `terminate()` behaves while the user is typing in a note, or while a sheet is open;
- whether Full Disk Access survives rebuilds.

## Decision

1. **Never write Stickies files while Stickies is running.** This is a hard rule, enforced in code:
   check `NSRunningApplication` immediately before every file write and abort if Stickies is
   running. Finding 6 shows that a single mistake silently stops one note from syncing until the
   user notices.
2. **Text edits while Stickies runs: background AX ranged replace** (findings 2 and 5). This is
   the main path from the phone and needs no focus.
3. **Creating a note while Stickies runs: AX *New Note*** (finding 1), with the default color.
4. **Formatting, color, and deleting notes from the phone are applied while Stickies is closed**
   (findings 3, 4, 6 and 12). They go into a queue and are applied (verified by findings 9, 10 and 13):
   - straight away if Stickies isn't running; or
   - by a short **quit → write files → relaunch** cycle, run only when the user has been idle
     (for example, 5 or more minutes without input) and no note has unsaved changes. The
     relaunch must not activate Stickies (`NSWorkspace.OpenConfiguration.activates = false`).
     The menu shows how many changes are waiting, plus *Apply now*.
   - Until then, the phone shows these changes as *pending on Mac*.
5. **Deletion detection** reads the `.rtfd` folders, not `.SavedStickiesState` (finding 7).
6. **Data access:** require **Full Disk Access** as the main path. TCC applies it with the
   designated requirement, like Accessibility, so it should survive rebuilds; this still has to
   be confirmed. The "access data from other apps" consent is no longer relied on (finding 8).
   `PermissionDoctor` still reads on a background thread with a timeout.

Text edits to a note that has phone-side formatting changes pending go through AX like any other
edit (finding 11 shows the existing formatting is kept); the formatting is applied at the next
closed-Stickies cycle.

## Follow-ups (before Phase 4)

- Measure the save delay for real keystrokes, with the user typing.
- Check how `terminate()` behaves while the user is typing or a sheet is open. The cycle only
  runs when the user is idle, but it must fail safe: if Stickies doesn't quit within a few
  seconds, abandon the cycle without writing anything.
- Check that a note's color from the state entry is shown (the spike copied an existing entry's
  colors but didn't verify them on screen).
- Confirm that Full Disk Access survives a rebuild.
