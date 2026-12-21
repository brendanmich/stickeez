import Automerge
import Foundation

/// Replaces the text of `obj` with `newText` using the line-aware diff from ADR 0003: diff by lines
/// (Myers, via CollectionDifference), and by characters only inside a single changed line.
/// Offsets are Unicode scalars, matching `Document`'s default text encoding.
public func lineAwareUpdate(_ doc: Document, _ obj: ObjId, to newText: String) throws {
    let old = splitLines(try doc.text(obj: obj)), new = splitLines(newText)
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
    // From the end, so earlier offsets stay valid.
    for (o, n) in hunks.reversed() {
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
        var insert = String.UnicodeScalarView()
        insert.append(contentsOf: newPart)
        try doc.spliceText(obj: obj, start: UInt64(start), delete: Int64(oldPart.count), value: String(insert))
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
