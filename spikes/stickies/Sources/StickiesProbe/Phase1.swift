// Phase 1 run (2026-12-20): background-only operations on a new spike note.
import AppKit
import ApplicationServices
import Foundation

func runPhase1() {
    // MARK: - 0. Permissions

    let axTrusted = AXIsProcessTrustedWithOptions(
        [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
    let readStatus = readDirWithTimeout(20)
    record("permissions", ["axTrusted": axTrusted, "stickiesRead": readStatus])
    if !axTrusted || readStatus != "ok" { finish("needs-permissions") }

    let originalFront = NSWorkspace.shared.frontmostApplication

    // MARK: - 1. Launch Stickies (in background) and inventory windows (counts/frames only)

    if NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.Stickies").isEmpty {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        p.arguments = ["-g", "-a", "Stickies"]
        try? p.run()
        p.waitUntilExit()
        _ = waitFor(10) { !NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.Stickies").isEmpty }
        sleep(2)
    }
    guard let stickies = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.Stickies").first else {
        finish("stickies-not-running")
    }
    let app = AXUIElementCreateApplication(stickies.processIdentifier)
    func windows() -> [AXUIElement] { (attr(app, kAXWindowsAttribute) as? [AXUIElement]) ?? [] }

    let before = windows()
    let filesBefore = noteUUIDs()
    record("inventory", ["windowCount": before.count, "noteFiles": filesBefore.count, "frontmost": frontmost()])

    // MARK: - 2. New note via File > New Note

    guard let menuBar = element(attr(app, kAXMenuBarAttribute)) else { finish("no-menubar") }
    guard let newItem = findMenuItem(menuBar, "New Note") else { finish("no-new-note-item") }
    let front0 = frontmost()
    let pressNew = AXUIElementPerformAction(newItem, kAXPressAction as CFString)
    var spike: AXUIElement?
    _ = waitFor(5) {
        spike = windows().first { w in !before.contains { CFEqual($0, w) } }
        return spike != nil
    }
    guard let spikeWin = spike, let ta = textArea(spikeWin) else {
        record("newNote", ["press": pressNew.rawValue, "found": false])
        finish("new-note-window-not-found")
    }
    let initial = "\(marker) alpha beta gamma delta"
    let t0 = Date()
    let setNew = AXUIElementSetAttributeValue(ta, kAXValueAttribute as CFString, initial as CFString)
    var spikeUUID: String?
    let createLatency = waitFor(30) {
        for u in noteUUIDs().subtracting(filesBefore) where readNote(u)?.string.contains(marker) == true {
            spikeUUID = u
            return true
        }
        return false
    }
    record("newNote", ["press": pressNew.rawValue, "setValue": setNew.rawValue,
                       "frontmostBefore": front0, "frontmostAfter": frontmost(),
                       "saveLatencyMs": createLatency as Any, "uuid": spikeUUID as Any,
                       "axTextMatches": text(spikeWin) == initial])
    guard let uuid = spikeUUID else { finish("new-note-never-saved") }

    /// Guard used before every write: the window must still be ours.
    func isSpike(_ w: AXUIElement) -> Bool { text(w)?.contains(marker) == true }

    /// Waits for the spike note's file to change after `since`, returns latency.
    func waitSave(_ since: Date, _ timeout: Double = 30) -> Int? {
        let start = since
        return waitFor(timeout) { (mtime(uuid) ?? .distantPast) > start }.map { _ in ms(start) }
    }

    // MARK: - 3. Bold "beta" via selection + Font > Bold (menu acts on key/main window)

    func betaRange() -> NSRange { ((text(spikeWin) ?? "") as NSString).range(of: "beta") }
    _ = AXUIElementSetAttributeValue(spikeWin, kAXMainAttribute as CFString, kCFBooleanTrue)
    let selBold = setRange(ta, betaRange())
    let boldItem = findMenuItem(menuBar, "Bold")
    let t1 = Date()
    let pressBold = boldItem.map { AXUIElementPerformAction($0, kAXPressAction as CFString).rawValue } ?? -1
    let boldLatency = waitSave(t1)
    record("bold", ["selectRange": selBold.rawValue, "boldItemFound": boldItem != nil, "press": pressBold,
                    "saveLatencyMs": boldLatency as Any, "runs": readNote(uuid).map(runs) ?? []])

    // MARK: - 4. Ranged replace outside the bold run (does formatting survive? does focus move?)

    func rangedReplace(_ find: String, _ replacement: String) -> [String: Any] {
        guard isSpike(spikeWin) else { return ["skipped": "not spike window"] }
        let r = ((text(spikeWin) ?? "") as NSString).range(of: find)
        guard r.location != NSNotFound else { return ["skipped": "\(find) not found"] }
        let fb = frontmost()
        let sel = setRange(ta, r)
        let t = Date()
        let set = AXUIElementSetAttributeValue(ta, kAXSelectedTextAttribute as CFString, replacement as CFString)
        let lat = waitSave(t)
        return ["selectRange": sel.rawValue, "setSelectedText": set.rawValue,
                "frontmostBefore": fb, "frontmostAfter": frontmost(),
                "saveLatencyMs": lat as Any, "axText": text(spikeWin) ?? "",
                "runs": readNote(uuid).map(runs) ?? []]
    }
    record("replaceOutsideBold", rangedReplace("gamma", "GAMMA-EDITED"))
    record("replaceInsideBold", rangedReplace("beta", "BETA2"))

    // MARK: - 5. Window <-> UUID matching by frame (counts only for other notes)

    let screenH = NSScreen.screens.first?.frame.height ?? 0
    var stateFrames: [String: CGRect] = [:]
    if let data = try? Data(contentsOf: stateURL),
       let arr = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [[String: Any]] {
        for e in arr {
            if let u = e["UUID"] as? String, let f = e["Frame"] as? String { stateFrames[u] = NSRectFromString(f) }
        }
    }
    func matchUUID(_ w: AXUIElement) -> String? {
        guard let f = frame(w) else { return nil }
        let cocoaY = screenH - f.origin.y - f.height
        return stateFrames.first { _, s in
            abs(s.origin.x - f.origin.x) < 2 && abs(s.origin.y - cocoaY) < 2 &&
                abs(s.width - f.width) < 2 && abs(s.height - f.height) < 2
        }?.key
    }
    let all = windows()
    let matched = all.filter { matchUUID($0) != nil }.count
    let distinct = Set(all.compactMap(matchUUID)).count
    record("frameMatch", ["windows": all.count, "stateEntries": stateFrames.count, "matched": matched,
                          "distinctMatches": distinct, "spikeInState": stateFrames[uuid] != nil,
                          "spikeMatchesItsUUID": matchUUID(spikeWin) == uuid,
                          "stateMtimeAfterEdits": stateMtime()?.timeIntervalSince(t0) as Any])

    // MARK: - 6. External file write while Stickies runs

    if let cur = readNote(uuid)?.mutableCopy() as? NSMutableAttributedString {
        let r = (cur.string as NSString).range(of: "delta")
        if r.location != NSNotFound {
            cur.replaceCharacters(in: r, with: "EXTERNAL")
            let wrapper = try? cur.fileWrapper(from: NSRange(location: 0, length: cur.length),
                                               documentAttributes: [.documentType: NSAttributedString.DocumentType.rtfd])
            let wrote = (try? wrapper?.write(to: dir.appendingPathComponent("\(uuid).rtfd"),
                                              options: .atomic, originalContentsURL: nil)) != nil
            sleep(3)
            let axSeesExternal = text(spikeWin)?.contains("EXTERNAL") == true
            let after = rangedReplace("alpha", "ALPHA") // any Stickies-side edit, then check the file
            record("externalWrite", ["wrote": wrote, "axSeesExternalAfter3s": axSeesExternal,
                                     "fileKeepsExternalAfterStickiesSave": readNote(uuid)?.string.contains("EXTERNAL") == true,
                                     "followupEdit": after["saveLatencyMs"] as Any])
        }
    }

    // MARK: - 7. Real keystrokes: save latency for typing (only if focus is verified on the spike note)

    stickies.activate()
    _ = AXUIElementPerformAction(spikeWin, kAXRaiseAction as CFString)
    _ = AXUIElementSetAttributeValue(spikeWin, kAXMainAttribute as CFString, kCFBooleanTrue)
    usleep(500_000)
    let endPos = ((text(spikeWin) ?? "") as NSString).length
    _ = setRange(ta, NSRange(location: endPos, length: 0))
    let focused = element(attr(app, kAXFocusedUIElementAttribute))
    if let focused, CFEqual(focused, ta), isSpike(spikeWin), frontmost() == "com.apple.Stickies" {
        for _ in 0..<3 {
            CGEvent(keyboardEventSource: nil, virtualKey: 12, keyDown: true)?.post(tap: .cghidEventTap)   // "q"
            CGEvent(keyboardEventSource: nil, virtualKey: 12, keyDown: false)?.post(tap: .cghidEventTap)
            usleep(150_000)
        }
        let t = Date()
        let lat = waitSave(t, 60)
        record("typing", ["saveLatencyMsAfterLastKey": lat as Any, "axTextEndsWithQQQ": text(spikeWin)?.hasSuffix("qqq") == true])
    } else {
        record("typing", ["skipped": "focus not verified on spike note", "frontmost": frontmost()])
    }

    // MARK: - 8. Close (delete) the spike note via File > Close; record any sheet

    var closeInfo: [String: Any] = [:]
    if isSpike(spikeWin), let focusedWin = element(attr(app, kAXFocusedWindowAttribute)), CFEqual(focusedWin, spikeWin),
       let closeItem = findMenuItem(menuBar, "Close") {
        closeInfo["press"] = AXUIElementPerformAction(closeItem, kAXPressAction as CFString).rawValue
        usleep(800_000)
        let sheet = children(spikeWin).first { role($0) == kAXSheetRole }
            ?? windows().first { w in role(w) == kAXSheetRole || (attr(w, kAXSubroleAttribute) as? String) == "AXDialog" }
        if let sheet {
            let buttons = children(sheet).filter { role($0) == kAXButtonRole }
            let titles = buttons.map(title)
            closeInfo["sheetButtons"] = titles
            closeInfo["sheetText"] = children(sheet).compactMap { attr($0, kAXValueAttribute) as? String }
            if let del = buttons.first(where: { title($0).range(of: "delete|don.?t save", options: [.regularExpression, .caseInsensitive]) != nil }) {
                closeInfo["pressed"] = title(del)
                _ = AXUIElementPerformAction(del, kAXPressAction as CFString)
            }
        } else {
            closeInfo["sheet"] = false
        }
        closeInfo["fileRemovedMs"] = waitFor(10) { !noteUUIDs().contains(uuid) } as Any
        closeInfo["windowGone"] = !windows().contains { CFEqual($0, spikeWin) }
    } else {
        closeInfo["skipped"] = "spike window not focused; left open for manual cleanup"
    }
    record("close", closeInfo)

    originalFront?.activate()
    finish("done")
}
