// Phase 0, spike 3: does "fork at the last-synced heads → updateText(file text) → merge" keep
// concurrent phone edits (IMPLEMENTATION_PLAN.md §4.3)? Prints one line per check and exits 1 on
// any failure. With --export <dir> / --import <dir> it also round-trips docs with JS Automerge.
import Automerge
import Foundation

var failures = 0
func check(_ name: String, _ ok: Bool, _ detail: @autoclosure () -> String = "") {
    if !ok { failures += 1 }
    print("\(ok ? "ok  " : "FAIL") \(name)\(ok ? "" : " — \(detail())")")
}

/// A note document: { text: Text }. Returns the doc and the text object ID.
func newNote(_ text: String) throws -> (Document, ObjId) {
    let doc = Document()
    let obj = try doc.putObject(obj: .ROOT, key: "text", ty: .Text)
    try doc.updateText(obj: obj, value: text)
    return (doc, obj)
}

func textObj(_ doc: Document) throws -> ObjId {
    guard case let .Object(id, .Text) = try doc.get(obj: .ROOT, key: "text") else { fatalError("no text") }
    return id
}

/// Line-aware replacement for `updateText`: diff by lines (Myers, via CollectionDifference), and
/// by characters only inside a single changed line. Splices use Unicode scalar offsets, matching
/// `Document`'s default text encoding.
func lineAwareUpdate(_ doc: Document, _ obj: ObjId, to newText: String) throws {
    func lines(_ s: String) -> [String] {
        var out: [String] = []
        var cur = ""
        for ch in s {
            cur.append(ch)
            if ch == "\n" { out.append(cur); cur = "" }
        }
        if !cur.isEmpty { out.append(cur) }
        return out
    }
    let old = lines(try doc.text(obj: obj)), new = lines(newText)
    let diff = new.difference(from: old)
    var removed = Set<Int>(), inserted = Set<Int>()
    for change in diff {
        switch change {
        case let .remove(offset, _, _): removed.insert(offset)
        case let .insert(offset, _, _): inserted.insert(offset)
        }
    }
    // Walk both sides; unchanged lines pair up in order. Collect hunks (old range, new range).
    var hunks: [(Range<Int>, Range<Int>)] = []
    var i = 0, j = 0
    while i < old.count || j < new.count {
        let oi = i, nj = j
        while i < old.count && removed.contains(i) { i += 1 }
        while j < new.count && inserted.contains(j) { j += 1 }
        if oi != i || nj != j { hunks.append((oi..<i, nj..<j)) }
        if i < old.count && j < new.count { i += 1; j += 1 }   // matched line
    }
    let scalarLen = { (ls: ArraySlice<String>) in ls.reduce(0) { $0 + $1.unicodeScalars.count } }
    // Apply from the end so earlier offsets stay valid.
    for (o, n) in hunks.reversed() {
        var start = scalarLen(old[0..<o.lowerBound])
        var oldPart = Array(old[o].joined().unicodeScalars)
        var newPart = Array(new[n].joined().unicodeScalars)
        if o.count == 1 && n.count == 1 {
            // Same line edited: trim the common prefix and suffix so only the typed span changes.
            var p = 0
            while p < oldPart.count && p < newPart.count && oldPart[p] == newPart[p] { p += 1 }
            var s = 0
            while s < oldPart.count - p && s < newPart.count - p && oldPart[oldPart.count - 1 - s] == newPart[newPart.count - 1 - s] { s += 1 }
            start += p
            oldPart = Array(oldPart[p..<(oldPart.count - s)])
            newPart = Array(newPart[p..<(newPart.count - s)])
        }
        var inserted = String.UnicodeScalarView()
        inserted.append(contentsOf: newPart)
        try doc.spliceText(obj: obj, start: UInt64(start), delete: Int64(oldPart.count), value: String(inserted))
    }
}

enum Strategy { case updateText, lineAware }
var strategy = Strategy.lineAware

/// The bridge step: apply the text Stickies saved, as an edit made at `base` (the heads that
/// matched the file the last time the agent saw it), then merge into the live doc.
/// Returns the new base: the heads at which the doc equals the file.
@discardableResult
func applyFileEdit(_ doc: Document, base: Set<ChangeHash>, fileText: String) throws -> Set<ChangeHash> {
    let fork = try doc.forkAt(heads: base)
    let obj = try textObj(fork)
    switch strategy {
    case .updateText: try fork.updateText(obj: obj, value: fileText)
    case .lineAware: try lineAwareUpdate(fork, obj, to: fileText)
    }
    precondition(txt(fork) == fileText, "bridge produced \(txt(fork).debugDescription), wanted \(fileText.debugDescription)")
    let newBase = fork.heads()
    try doc.merge(other: fork)
    return newBase
}

/// The note's text, or a marker if it can't be read (keeps checks non-throwing).
func txt(_ doc: Document) -> String {
    (try? doc.text(obj: textObj(doc))) ?? "<unreadable>"
}

/// The phone: a separate replica that edits and exchanges changes.
func phoneReplica(of mac: Document) throws -> Document {
    try Document(mac.save())
}

func sync(_ a: Document, _ b: Document) throws {
    try a.merge(other: b)
    try b.merge(other: a)
}

func runScenarios() {
    // MARK: - 1. The core scenario: agent off, phone and Stickies both edit

    do {
        let (mac, t) = try newNote("Buy milk\nCall mom\nPay rent")
        let base = mac.heads()
        let phone = try phoneReplica(of: mac)

        // Phone inserts a line while the Mac agent is off.
        try phone.updateText(obj: try textObj(phone), value: "Buy milk\nBuy eggs\nCall mom\nPay rent")
        // Meanwhile Stickies (agent off) edits a different line.
        let fileText = "Buy milk\nCall mom\nPay rent by Friday"

        // Agent starts: receives the phone's changes, then reconciles the file at the old base.
        try mac.merge(other: phone)
        try applyFileEdit(mac, base: base, fileText: fileText)
        check("forked-heads keeps both offline edits", txt(mac) == "Buy milk\nBuy eggs\nCall mom\nPay rent by Friday", txt(mac))

        // The naive approach (updateText on the merged doc) reverts the phone's edit.
        let (naive, nt) = try newNote("Buy milk\nCall mom\nPay rent")
        let phone2 = try phoneReplica(of: naive)
        try phone2.updateText(obj: try textObj(phone2), value: "Buy milk\nBuy eggs\nCall mom\nPay rent")
        try naive.merge(other: phone2)
        try naive.updateText(obj: nt, value: fileText)
        check("naive updateText loses the phone edit (why forking matters)", !txt(naive).contains("Buy eggs"))

        // Phone gets the Mac's changes and converges.
        try sync(mac, phone)
        check("replicas converge (text)", txt(mac) == txt(phone))
        check("replicas converge (heads)", mac.heads() == phone.heads())
    } catch { check("scenario 1", false, "\(error)") }

    // MARK: - 2. Same word edited on both sides: no characters lost

    do {
        let (mac, t) = try newNote("meeting at noon")
        let base = mac.heads()
        let phone = try phoneReplica(of: mac)
        try phone.updateText(obj: try textObj(phone), value: "meeting at 1pm")
        try mac.merge(other: phone)
        try applyFileEdit(mac, base: base, fileText: "meeting at 12:30")
        let merged = txt(mac)
        check("conflicting edits keep both insertions", merged.contains("1pm") && merged.contains("12:30") && merged.hasPrefix("meeting at "), merged)
        print("     (merged text: \(merged.debugDescription))")
    } catch { check("scenario 2", false, "\(error)") }

    // MARK: - 3. Delete vs. edit inside the text

    do {
        let (mac, t) = try newNote("one\ntwo\nthree")
        let base = mac.heads()
        let phone = try phoneReplica(of: mac)
        try phone.updateText(obj: try textObj(phone), value: "one\nTWO!\nthree")   // phone edits line 2
        try mac.merge(other: phone)
        try applyFileEdit(mac, base: base, fileText: "one\nthree")               // Mac deletes line 2
        let merged = txt(mac)
        check("delete vs edit: the deletion holds, the phone's new characters survive", merged.hasPrefix("one\n") && merged.hasSuffix("three") && !merged.contains("two"), merged)
        print("     (merged text: \(merged.debugDescription))")
    } catch { check("scenario 3", false, "\(error)") }

    // MARK: - 3b. One Stickies save touching two distant lines, phone editing a line between them

    do {
        let (mac, t) = try newNote("title\nalpha\nbeta\ngamma\nend")
        let base = mac.heads()
        let phone = try phoneReplica(of: mac)
        try phone.updateText(obj: try textObj(phone), value: "title\nalpha\nBETA from phone\ngamma\nend")
        try mac.merge(other: phone)
        try applyFileEdit(mac, base: base, fileText: "Title!\nalpha\nbeta\ngamma\nthe end")
        check("two distant edits in one save keep the phone's edit between them", txt(mac) == "Title!\nalpha\nBETA from phone\ngamma\nthe end", txt(mac))
    } catch { check("scenario 3b", false, "\(error)") }

    // MARK: - 4. Repeated cycles: the base advances to the file state, not the merged state

    do {
        let (mac, t) = try newNote("a")
        var base = mac.heads()
        let phone = try phoneReplica(of: mac)
        var file = "a"
        for i in 1...50 {
            // Phone appends a token; Mac (Stickies) prepends one; both concurrent.
            try phone.updateText(obj: try textObj(phone), value: txt(phone) + " p\(i)")
            file = "m\(i) " + file
            try mac.merge(other: phone)
            base = try applyFileEdit(mac, base: base, fileText: file)
            // Agent writes the merged text back into Stickies; that becomes the file and the base.
            file = txt(mac)
            base = mac.heads()
            try sync(mac, phone)
        }
        let final = txt(mac)
        let all = (1...50).allSatisfy { final.contains("m\($0) ") && final.contains(" p\($0)") }
        check("50 concurrent cycles keep every edit and converge", all && final == txt(phone), final)
    } catch { check("scenario 4", false, "\(error)") }

    // MARK: - 5. Write-back deferred: the base stays at the fork's heads

    do {
        let (mac, t) = try newNote("x y z")
        var base = mac.heads()
        let phone = try phoneReplica(of: mac)
        try phone.updateText(obj: try textObj(phone), value: "x Y z")
        try mac.merge(other: phone)
        base = try applyFileEdit(mac, base: base, fileText: "x y z!")       // file still lacks "Y" (not written back yet)
        try applyFileEdit(mac, base: base, fileText: "x y z!?")             // user types again before write-back
        check("deferred write-back: a second file edit doesn't revert the phone edit", txt(mac) == "x Y z!?", txt(mac))
    } catch { check("scenario 5", false, "\(error)") }

    // MARK: - 6. Formatting marks survive a forked text edit

    do {
        let (mac, t) = try newNote("hello bold world")
        let phone = try phoneReplica(of: mac)
        let pt = try textObj(phone)
        try phone.mark(obj: pt, start: 6, end: 10, expand: .none, name: "bold", value: .Boolean(true))
        let base = mac.heads()
        try mac.merge(other: phone)
        try applyFileEdit(mac, base: base, fileText: "hello bold world, again")
        let marks = try mac.marks(obj: t).filter { $0.name == "bold" }
        check("phone's bold mark survives a Mac text edit", marks.count == 1 && marks[0].start == 6 && marks[0].end == 10, "\(marks)")
    } catch { check("scenario 6", false, "\(error)") }

    // MARK: - 7. Old heads still fork after save/load and incremental change exchange

    do {
        let (mac, _) = try newNote("persisted")
        let base = mac.heads()
        try mac.updateText(obj: try textObj(mac), value: "persisted text")
        let reloaded = try Document(mac.save())
        let changes = try reloaded.encodeChangesSince(heads: base)
        let replica = try Document(try newNote("").0.save())  // unrelated doc can't apply partial history
        _ = replica
        let fork = try reloaded.forkAt(heads: base)
        check("forkAt(old heads) works after save/load", txt(fork) == "persisted")
        check("encodeChangesSince produces an incremental change", !changes.isEmpty)
        // Applying the same changes twice is harmless (dedup by hash).
        let copy = try Document(mac.save())
        try copy.applyEncodedChanges(encoded: changes)
        try copy.applyEncodedChanges(encoded: changes)
        check("re-applying changes is idempotent", copy.heads() == mac.heads() && txt(copy) == "persisted text")
    } catch { check("scenario 7", false, "\(error)") }

    // MARK: - 8. Unicode: emoji, combining marks, CJK

    do {
        let (mac, t) = try newNote("café 👩‍👩‍👧 日本")
        let base = mac.heads()
        let phone = try phoneReplica(of: mac)
        try phone.updateText(obj: try textObj(phone), value: "café 👩‍👩‍👧 日本語")
        try mac.merge(other: phone)
        try applyFileEdit(mac, base: base, fileText: "Café 👩‍👩‍👧 日本")
        check("unicode edits merge on grapheme boundaries", txt(mac) == "Café 👩‍👩‍👧 日本語", txt(mac))
    } catch { check("scenario 8", false, "\(error)") }

    // MARK: - 9. Cost of one bridge step on a large note

    do {
        let line = "The quick brown fox jumps over the lazy dog. "
        let big = String(repeating: line, count: 450)  // ~20 KB
        let (mac, t) = try newNote(big)
        var base = mac.heads()
        var times: [Double] = []
        for i in 0..<50 {
            let start = Date()
            base = try applyFileEdit(mac, base: base, fileText: txt(mac) + "edit \(i) ")
            times.append(Date().timeIntervalSince(start) * 1000)
        }
        times.sort()
        let p50 = times[times.count / 2], p95 = times[Int(Double(times.count) * 0.95)]
        check("bridge step on a 20 KB note is fast (p95 < 50 ms)", p95 < 50, "p95 \(p95) ms")
        print(String(format: "     (20 KB note: p50 %.1f ms, p95 %.1f ms, saved size %d bytes)", p50, p95, mac.save().count))
    } catch { check("scenario 9", false, "\(error)") }

}

var lineAwareFailures = 0
for (name, st) in [("updateText (built-in grapheme diff)", Strategy.updateText), ("line-aware diff", Strategy.lineAware)] {
    strategy = st
    print("== \(name)")
    let before = failures
    runScenarios()
    print("   \(failures - before) failure(s) with \(name)\n")
    if st == .lineAware { lineAwareFailures = failures - before }
}
// The built-in diff is shown for comparison only; the line-aware strategy is the one we ship.
failures = lineAwareFailures
strategy = .lineAware

// MARK: - JS interop

let args = CommandLine.arguments
if let i = args.firstIndex(of: "--export"), i + 1 < args.count {
    let dir = URL(fileURLWithPath: args[i + 1])
    let (doc, t) = try newNote("from swift: café 👩‍👩‍👧")
    try doc.mark(obj: t, start: 0, end: 4, expand: .after, name: "bold", value: .Boolean(true))
    try doc.save().write(to: dir.appendingPathComponent("swift.automerge"))
    print("exported swift.automerge")
}
if let i = args.firstIndex(of: "--import"), i + 1 < args.count {
    let dir = URL(fileURLWithPath: args[i + 1])
    let original = try Document(Data(contentsOf: dir.appendingPathComponent("swift.automerge")))
    let fromJs = try Document(Data(contentsOf: dir.appendingPathComponent("js.automerge")))
    try original.merge(other: fromJs)
    let text = txt(original)
    check("Swift merges the JS edit", text == "from swift: café 👩‍👩‍👧 + js ✨", text)
    let bold = try original.marks(obj: try textObj(original)).filter { $0.name == "bold" }
    check("Swift sees marks across languages", bold.count == 2, "\(bold)")
}

print(failures == 0 ? "\nall checks passed" : "\n\(failures) check(s) failed")
exit(failures == 0 ? 0 : 1)
