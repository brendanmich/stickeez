# ADR 0003: Bridge merge with forked heads and a line-aware diff

- **Status:** Accepted (Phase 0, spike 3)
- **Date:** 2026-12-20
- **Spike code:** `spikes/merge/` (Swift probe, plus `js/roundtrip.mjs` for JS interop)
- **Tested with:** automerge-swift 0.7.2, `@automerge/automerge` 3.6.0, Command Line Tools 26.6

## Context

The Mac agent only sees whole-file snapshots of each sticky. §4.3 of the plan proposes that when
Stickies saves, the agent forks the note's Automerge doc at `bridgeHeads` (the heads at which the
doc and the file last agreed), applies the new file text on the fork, and merges the fork back,
so remote (phone) edits that Stickies hasn't seen yet are kept. We needed to confirm this works,
measure its cost, and check that Swift and JS Automerge interoperate.

## Findings

The probe runs every scenario twice: once with Automerge's built-in `updateText` (a grapheme
diff) and once with a line-aware diff (below).

| # | Scenario | `updateText` | Line-aware |
|---|---|---|---|
| 1 | Agent off: phone adds a line, Stickies edits another; agent starts and reconciles | ✅ both kept | ✅ |
| 1b | Same, but `updateText` on the merged doc instead of a fork | ❌ phone edit reverted (why forking is needed) | — |
| 2 | Same word edited on both sides | ✅ both insertions kept (`"meeting at 1pm12:30"`) | ✅ same |
| 3 | Stickies deletes a line the phone edited | ❌ `"one\nTWO!hree"`: the diff deleted `wo\nt` instead of `two\n`, eating the next line's first letter | ✅ `"one\nTWO!three"` |
| 3b | One save edits two distant lines; the phone edited a line between them | ✅ | ✅ |
| 4 | 50 concurrent cycles (phone appends, Stickies prepends, write-back each time) | ✅ every edit kept, replicas converge | ✅ |
| 5 | Write-back deferred: a second Stickies save before the merged text was written back | ✅ phone edit kept (base = fork heads) | ✅ |
| 6 | Phone bolds a range; Stickies edits elsewhere | ✅ mark survives | ✅ |
| 7 | `forkAt(old heads)` after save/load; re-applying the same changes | ✅ works; idempotent | ✅ |
| 8 | Emoji ZWJ sequences, combining marks, CJK | ✅ | ✅ |
| 9 | Cost of one bridge step on a 20 KB note | p50 24 ms, p95 25 ms | p50 25 ms, p95 26 ms |

**JS interop:** JS `@automerge/automerge` 3.6 loads a Swift-written doc (text, emoji and a bold
mark); Swift loads the JS edit and sees both marks. Indices differ by API (Swift's default text
encoding is Unicode scalars, JS uses UTF-16), but the documents themselves are identical, so this
matters only to code that converts indices.

## Decision

1. **Bridge step:** fork at `bridgeHeads` → apply the file text with the **line-aware diff** →
   merge. The new `bridgeHeads` are the fork's heads (the state that matches the file), not the
   merged heads, until the merged text has been written back to Stickies.
2. **Line-aware diff** (`lineAwareUpdate` in the spike):
   - Diff the old and new text by lines (`CollectionDifference`, Myers) and group the changes
     into hunks.
   - A hunk that replaces exactly one line with one line is narrowed to the changed characters
     (common prefix and suffix), so typing stays character-precise.
   - Any other hunk replaces whole lines.
   - Splice offsets are in Unicode scalars, matching `Document`'s default encoding.
3. Concurrent edits to the same word interleave (finding 2). That is standard CRDT behavior and
   matches Apple Notes; no extra handling.
4. A delete of a line that the phone edited concurrently keeps the phone's characters but drops
   the line break (`"one\nTWO!three"`). This is acceptable for v1 and documented as a known
   limitation.

## Follow-ups

- Port `lineAwareUpdate` into `StickiesBridge` with unit tests (Phase 2).
- Marks: the bridge must also reconcile formatting from the RTF (bold, italic, …) on the fork.
  Formatting edits on the Mac are applied per range after the text diff, using the same hunk map.
