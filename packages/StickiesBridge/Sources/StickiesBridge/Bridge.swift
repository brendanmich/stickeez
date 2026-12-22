import Automerge
import Foundation

/// The forked-heads bridge step (plan §4.3, ADR 0003).
public enum Bridge {
    /// Applies what Stickies has on disk to `doc` as an edit made at `bridgeHeads`, then merges it
    /// in, so remote edits merged since then are kept.
    ///
    /// `base` is what the file held at `bridgeHeads` (`FileBase`): only the differences between it
    /// and `content` become edits. Without it (or if it no longer matches the doc's text at those
    /// heads), the doc at `bridgeHeads` stands in for it.
    ///
    /// Returns the new bridge heads: the fork's heads, whose text matches the file. Returns
    /// `bridgeHeads` unchanged if the file brings nothing new.
    public static func applyFromStickies(
        doc: Document,
        bridgeHeads: Set<ChangeHash>,
        base: FileBase? = nil,
        content: NoteContent,
        meta: NoteDoc.Meta,
        deviceId: String,
        now: Date = Date()
    ) throws -> Set<ChangeHash> {
        let fork = try doc.forkAt(heads: bridgeHeads)
        let obj = try NoteDoc.textObj(fork)
        let forkText = try fork.text(obj: obj)
        let matching = base.flatMap { $0.content.text.unicodeScalars.elementsEqual(forkText.unicodeScalars) ? $0 : nil }
        let base = try matching ?? FileBase(content: NoteDoc.content(fork))
        let edits = lineAwareEdits(from: forkText, to: content.text)
        for e in edits.reversed() {
            var insert = String.UnicodeScalarView()
            insert.append(contentsOf: e.insert)
            try fork.spliceText(obj: obj, start: UInt64(e.start), delete: Int64(e.delete), value: String(insert))
        }
        try NoteDoc.mergeMarks(fork, obj, base: base, edits: edits, file: content)
        try NoteDoc.writeMeta(fork, meta, content: content)
        if fork.heads() == bridgeHeads { return bridgeHeads }
        try NoteDoc.stamp(fork, deviceId: deviceId, now: now)
        let newHeads = fork.heads()
        try doc.merge(other: fork)
        return newHeads
    }
}
