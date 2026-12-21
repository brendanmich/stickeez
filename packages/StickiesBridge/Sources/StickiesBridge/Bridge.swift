import Automerge
import Foundation

/// The forked-heads bridge step (plan §4.3, ADR 0003).
public enum Bridge {
    /// Applies what Stickies has on disk to `doc` as an edit made at `bridgeHeads`, the heads at
    /// which the doc and the file last agreed, then merges it in. Remote edits merged since then
    /// are kept.
    ///
    /// Returns the new bridge heads: the fork's heads, which match the file. They become the
    /// merged heads only once the merged text has been written back to Stickies (Phase 4).
    /// Returns `bridgeHeads` unchanged if the file matches the doc at those heads.
    public static func applyFromStickies(
        doc: Document,
        bridgeHeads: Set<ChangeHash>,
        content: NoteContent,
        meta: NoteDoc.Meta,
        deviceId: String,
        now: Date = Date()
    ) throws -> Set<ChangeHash> {
        let fork = try doc.forkAt(heads: bridgeHeads)
        let obj = try NoteDoc.textObj(fork)
        try lineAwareUpdate(fork, obj, to: content.text)
        try NoteDoc.reconcileMarks(fork, obj, want: content.marks)
        try NoteDoc.writeMeta(fork, meta, content: content)
        if fork.heads() == bridgeHeads { return bridgeHeads }
        try NoteDoc.stamp(fork, deviceId: deviceId, now: now)
        let newHeads = fork.heads()
        try doc.merge(other: fork)
        return newHeads
    }
}
