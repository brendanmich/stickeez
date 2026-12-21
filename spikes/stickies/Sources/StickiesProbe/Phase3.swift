// Phase 3: the closed-Stickies write path. Quits Stickies, writes a new spike note (with bold text
// and a copied color) plus its state entry, relaunches Stickies without activating it, checks the
// note and its bold via AX, tests background edits next to and inside the bold, then deletes the
// note (close button first, closed-path delete as fallback). Other notes are only hashed.
import AppKit
import ApplicationServices
import CryptoKit
import Foundation

func runPhase3() {
    log["phase"] = 3
    let ax = AXIsProcessTrusted(), read = readDirWithTimeout(15)
    record("permissions", ["axTrusted": ax, "stickiesRead": read])
    guard ax, read == "ok" else { finish("needs-permissions") }

    let bundleID = "com.apple.Stickies"
    // NSRunningApplication state only updates on the main run loop, which this probe blocks,
    // so check the process itself.
    func alive(_ a: NSRunningApplication) -> Bool { kill(a.processIdentifier, 0) == 0 }
    func running() -> NSRunningApplication? {
        NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).first(where: alive)
    }
    func hashes() -> [String: String] {
        var out: [String: String] = [:]
        for u in noteUUIDs() {
            let d = (try? Data(contentsOf: dir.appendingPathComponent("\(u).rtfd/TXT.rtf"))) ?? Data()
            out[u] = SHA256.hash(data: d).map { String(format: "%02x", $0) }.joined()
        }
        return out
    }
    func readState() -> [[String: Any]] {
        guard let d = try? Data(contentsOf: stateURL),
              let a = try? PropertyListSerialization.propertyList(from: d, format: nil) as? [[String: Any]] else { return [] }
        return a
    }
    func writeState(_ a: [[String: Any]]) throws {
        let d = try PropertyListSerialization.data(fromPropertyList: a, format: .xml, options: 0)
        try d.write(to: stateURL, options: .atomic)
    }
    func quit(_ label: String) -> Bool {
        guard let app = running() else { record(label, ["wasRunning": false]); return true }
        let sent = app.terminate()
        let gone = waitFor(60) { !alive(app) }
        record(label, ["wasRunning": true, "terminateSent": sent, "quitMs": gone as Any])
        return gone != nil
    }
    func launch(_ label: String) -> NSRunningApplication? {
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID) else { return nil }
        let cfg = NSWorkspace.OpenConfiguration()
        cfg.activates = false
        let fb = frontmost(), t = Date()
        let sem = DispatchSemaphore(value: 0)
        var err: String?
        NSWorkspace.shared.openApplication(at: url, configuration: cfg) { _, e in err = e.map { "\($0)" }; sem.signal() }
        _ = sem.wait(timeout: .now() + 20)
        let up = waitFor(15) { running() != nil }
        usleep(1_500_000) // let windows restore
        record(label, ["error": err as Any, "launchMs": up.map { _ in ms(t) } as Any,
                       "frontmostBefore": fb, "frontmostAfter": frontmost()])
        return running()
    }

    let before = hashes()
    record("inventory", ["notes": before.count, "stateEntries": readState().count,
                         "staleDeletedEntryListed": stateFrames()["7ED11D80-F1FB-4E74-9665-D25CB169F007"] != nil])

    // 1. Quit Stickies; check that quitting didn't change any real note.
    guard quit("quit1") else { finish("stickies-did-not-quit") }
    let afterQuit = hashes()
    record("afterQuit", ["notesChangedByQuit": before.filter { afterQuit[$0.key] != $0.value }.count])

    // 2. Write the spike note and its state entry while Stickies is closed.
    let uuid = UUID().uuidString
    let base = NSFont(name: "Helvetica", size: 12) ?? NSFont.systemFont(ofSize: 12)
    let bold = NSFontManager.shared.convert(base, toHaveTrait: .boldFontMask)
    let body = NSMutableAttributedString(string: "\(marker) plain ", attributes: [.font: base])
    body.append(NSAttributedString(string: "BOLDWORD", attributes: [.font: bold]))
    body.append(NSAttributedString(string: " tail", attributes: [.font: base]))
    do {
        let wrapper = try body.fileWrapper(from: NSRange(location: 0, length: body.length),
                                           documentAttributes: [.documentType: NSAttributedString.DocumentType.rtfd])
        try wrapper.write(to: dir.appendingPathComponent("\(uuid).rtfd"), options: .atomic, originalContentsURL: nil)
        var state = readState()
        guard var entry = state.first else { finish("no-state-template") }
        entry["UUID"] = uuid
        entry["Frame"] = "{{700, 400}, {320, 160}}"
        entry["ExpandedSize"] = "{320, 160}"
        state.append(entry)
        try writeState(state)
        record("write", ["uuid": uuid, "files": (try? FileManager.default.contentsOfDirectory(
            atPath: dir.appendingPathComponent("\(uuid).rtfd").path)) ?? [], "fileRuns": readNote(uuid).map(runs) ?? []])
    } catch {
        record("write", ["error": "\(error)"])
        _ = launch("relaunchAfterWriteError")
        finish("write-failed")
    }

    // 3. Relaunch in the background and find the note.
    guard let stickies = launch("relaunch1") else { finish("relaunch-failed") }
    let app = AXUIElementCreateApplication(stickies.processIdentifier)
    func windows() -> [AXUIElement] { (attr(app, kAXWindowsAttribute) as? [AXUIElement]) ?? [] }
    func isSpike(_ w: AXUIElement) -> Bool { text(w)?.contains(marker) == true }
    _ = waitFor(10) { windows().contains(where: isSpike) }
    let spikes = windows().filter(isSpike)
    let afterRelaunch = hashes()
    record("found", ["windows": windows().count, "spikeWindows": spikes.count,
                     "spikeFrameMatchesUUID": spikes.first.flatMap { matchUUID($0, stateFrames()) } == uuid,
                     "notesChangedByRelaunch": before.filter { afterRelaunch[$0.key] != $0.value }.count,
                     "staleDeletedEntryListed": stateFrames()["7ED11D80-F1FB-4E74-9665-D25CB169F007"] != nil])
    guard spikes.count == 1, let win = spikes.first, let ta = textArea(win) else { finish("spike-not-shown") }

    // Bold as Stickies shows it, via the AX attributed string.
    func axBoldRuns() -> [[String: Any]] {
        let len = ((text(win) ?? "") as NSString).length
        var cf = CFRange(location: 0, length: len)
        var v: AnyObject?
        guard AXUIElementCopyParameterizedAttributeValue(ta, kAXAttributedStringForRangeParameterizedAttribute as CFString,
                                                         AXValueCreate(.cfRange, &cf)!, &v) == .success,
              let s = v as? NSAttributedString else { return [] }
        var out: [[String: Any]] = []
        s.enumerateAttribute(NSAttributedString.Key("AXFont"),
                             in: NSRange(location: 0, length: s.length)) { f, r, _ in
            let name = ((f as? [String: Any])?["AXFontName"] as? String) ?? "?"
            out.append(["text": (s.string as NSString).substring(with: r), "font": name])
        }
        return out
    }
    record("shown", ["axText": text(win) ?? "", "axRuns": axBoldRuns()])

    // 4. Background ranged edits next to and inside the bold run.
    func waitSave(_ since: Date) -> Int? { waitFor(15) { (mtime(uuid) ?? .distantPast) > since }.map { _ in ms(since) } }
    func replace(_ find: String, _ with: String) -> [String: Any] {
        guard isSpike(win) else { return ["skipped": "not spike window"] }
        let r = ((text(win) ?? "") as NSString).range(of: find)
        guard r.location != NSNotFound else { return ["skipped": "\(find) not found"] }
        let fb = frontmost()
        let sel = setRange(ta, r), t = Date()
        let set = AXUIElementSetAttributeValue(ta, kAXSelectedTextAttribute as CFString, with as CFString)
        return ["selectRange": sel.rawValue, "setSelectedText": set.rawValue, "frontmostBefore": fb,
                "frontmostAfter": frontmost(), "saveLatencyMs": waitSave(t) as Any,
                "axRuns": axBoldRuns(), "fileRuns": readNote(uuid).map(runs) ?? []]
    }
    record("editAfterBold", replace("tail", "TAIL2"))
    record("editBeforeBold", replace("plain", "PLAIN2"))
    record("editInsideBold", replace("WORD", "XYZ"))
    record("insertAtBoldEnd", {
        let r = ((text(win) ?? "") as NSString).range(of: "BOLDXYZ")
        guard r.location != NSNotFound else { return ["skipped": "BOLDXYZ not found"] }
        _ = setRange(ta, NSRange(location: r.location + r.length, length: 0))
        let t = Date()
        let set = AXUIElementSetAttributeValue(ta, kAXSelectedTextAttribute as CFString, "!" as CFString)
        return ["setSelectedText": set.rawValue, "saveLatencyMs": waitSave(t) as Any,
                "axRuns": axBoldRuns(), "fileRuns": readNote(uuid).map(runs) ?? []]
    }())

    // 5a. Delete via the close button on a healthy note (background).
    var info: [String: Any] = [:]
    if isSpike(win), let closeBtn = element(attr(win, kAXCloseButtonAttribute)) {
        let wins = windows()
        info["press"] = AXUIElementPerformAction(closeBtn, kAXPressAction as CFString).rawValue
        usleep(1_000_000)
        let sheet = children(win).first { role($0) == kAXSheetRole }
            ?? windows().first { w in !wins.contains { CFEqual($0, w) } }
        if let sheet {
            let bs = buttons(sheet)
            info["dialogButtons"] = bs.map(title)
            info["dialogText"] = staticTexts(sheet)
            if let del = bs.first(where: { title($0).range(of: "delete|don.?t save", options: [.regularExpression, .caseInsensitive]) != nil })
                ?? bs.first(where: { title($0) == "Cancel" }) {
                info["pressed"] = title(del)
                info["pressResult"] = AXUIElementPerformAction(del, kAXPressAction as CFString).rawValue
            }
        }
        info["fileRemovedMs"] = waitFor(10) { !noteUUIDs().contains(uuid) } as Any
        info["windowGone"] = !windows().contains(where: isSpike)
    } else {
        info["skipped"] = "close button not found"
    }
    info["frontmost"] = frontmost()
    record("closeButtonDelete", info)

    // 5b. Closed-path delete if the note is still there.
    if noteUUIDs().contains(uuid) || windows().contains(where: isSpike) {
        guard quit("quit2") else { finish("stickies-did-not-quit-for-delete") }
        try? FileManager.default.removeItem(at: dir.appendingPathComponent("\(uuid).rtfd"))
        try? writeState(readState().filter { ($0["UUID"] as? String) != uuid })
        _ = launch("relaunch2")
        usleep(1_000_000)
        record("closedPathDelete", ["fileExists": noteUUIDs().contains(uuid),
                                    "stateListsUUID": stateFrames()[uuid] != nil,
                                    "spikeWindowShown": windows().contains(where: isSpike)])
    }
    let end = hashes()
    record("final", ["realNotesChanged": before.filter { end[$0.key] != $0.value }.count,
                     "realNotesMissing": before.keys.filter { end[$0] == nil }.count,
                     "noteCount": end.count, "stickiesRunning": running() != nil, "frontmost": frontmost()])
    finish("done")
}
