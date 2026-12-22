import Automerge
import Foundation

/// One replacement in a text: `delete` scalars at `start` (an offset in the old text) become `insert`.
public struct TextEdit: Equatable, Sendable {
    public var start: Int
    public var delete: Int
    public var insert: [Unicode.Scalar]
}

/// The line-aware diff from ADR 0003: diff by lines (Myers, via CollectionDifference), and by
/// characters only inside a single changed line. Offsets are Unicode scalars, matching
/// `Document`'s default text encoding. Edits are in ascending order and don't overlap.
public func lineAwareEdits(from oldText: String, to newText: String) -> [TextEdit] {
    let old = splitLines(oldText), new = splitLines(newText)
    var removed = Set<Int>(), inserted = Set<Int>()
    for change in new.difference(from: old) {
        switch change {
        case let .remove(offset, _, _): removed.insert(offset)
        case let .insert(offset, _, _): inserted.insert(offset)
        }
    }
    // Unchanged lines pair up in order; everything between them is a hunk.
    var hunks: [(old: Range<Int>, new: Range<Int>)] = []
    var i = 0, j = 0
    while i < old.count || j < new.count {
        let oi = i, nj = j
        while i < old.count && removed.contains(i) { i += 1 }
        while j < new.count && inserted.contains(j) { j += 1 }
        if oi != i || nj != j { hunks.append((oi..<i, nj..<j)) }
        if i < old.count && j < new.count { i += 1; j += 1 }
    }
    var lineStart = [0]
    for line in old { lineStart.append(lineStart.last! + line.count) }
    var edits: [TextEdit] = []
    for (o, n) in hunks {
        var start = lineStart[o.lowerBound]
        var oldPart = Array(old[o].joined())
        var newPart = Array(new[n].joined())
        if o.count == 1 && n.count == 1 {
            var p = 0
            while p < oldPart.count && p < newPart.count && oldPart[p] == newPart[p] { p += 1 }
            var s = 0
            while s < oldPart.count - p && s < newPart.count - p && oldPart[oldPart.count - 1 - s] == newPart[newPart.count - 1 - s] { s += 1 }
            start += p
            oldPart = Array(oldPart[p..<(oldPart.count - s)])
            newPart = Array(newPart[p..<(newPart.count - s)])
        }
        edits.append(TextEdit(start: start, delete: oldPart.count, insert: newPart))
    }
    return edits
}

/// Replaces the text of `obj` with `newText` using `lineAwareEdits`.
public func lineAwareUpdate(_ doc: Document, _ obj: ObjId, to newText: String) throws {
    // From the end, so earlier offsets stay valid.
    for e in lineAwareEdits(from: try doc.text(obj: obj), to: newText).reversed() {
        var insert = String.UnicodeScalarView()
        insert.append(contentsOf: e.insert)
        try doc.spliceText(obj: obj, start: UInt64(e.start), delete: Int64(e.delete), value: String(insert))
    }
}

/// Where each old scalar offset ends up after `edits` (nil if it was deleted), and which new
/// offsets are inserted text.
struct EditMap {
    let newIndex: [Int?]
    let inserted: [Bool]

    init(oldLength: Int, newLength: Int, edits: [TextEdit]) {
        var map = [Int?](repeating: nil, count: oldLength)
        var ins = [Bool](repeating: false, count: newLength)
        var delta = 0, next = 0
        for e in edits {
            while next < e.start { map[next] = next + delta; next += 1 }
            for k in 0..<e.insert.count where e.start + delta + k < newLength { ins[e.start + delta + k] = true }
            next = e.start + e.delete
            delta += e.insert.count - e.delete
        }
        while next < oldLength { map[next] = next + delta; next += 1 }
        newIndex = map
        inserted = ins
    }
}

/// Lines as scalar arrays, each including its trailing "\n" (the last line may have none).
/// Scalars rather than Strings: String equality is canonical (precomposed "é" == "e" + U+0301),
/// which would pair lines whose scalar offsets differ.
func splitLines(_ s: String) -> [[Unicode.Scalar]] {
    var out: [[Unicode.Scalar]] = []
    var cur: [Unicode.Scalar] = []
    for u in s.unicodeScalars {
        cur.append(u)
        if u == "\n" { out.append(cur); cur = [] }
    }
    if !cur.isEmpty { out.append(cur) }
    return out
}
