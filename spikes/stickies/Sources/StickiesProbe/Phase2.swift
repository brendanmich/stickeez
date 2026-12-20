// Phase 2: operates only on the spike note left open by phase 1 (any window containing
// "STICKEEZ-SPIKE-"). Inspects state, activates Stickies via AX to test menu formatting and
// typing, re-tests background ranged edits against real bold text, then closes the note.
import AppKit
import ApplicationServices
import Foundation

func runPhase2() {
    log["phase"] = 2
    let prefix = "STICKEEZ-SPIKE-"
    let ax = AXIsProcessTrusted(), read = readDirWithTimeout(120) // wait for the consent click
    record("permissions", ["axTrusted": ax, "stickiesRead": read])
    guard ax, read == "ok" else { finish("needs-permissions") }
    guard let stickies = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.Stickies").first else {
        finish("stickies-not-running")
    }
    let app = AXUIElementCreateApplication(stickies.processIdentifier)
    func windows() -> [AXUIElement] { (attr(app, kAXWindowsAttribute) as? [AXUIElement]) ?? [] }
    func isSpike(_ w: AXUIElement) -> Bool { text(w)?.contains(prefix) == true }

    // Inspect: window roles and sheets; text only for the spike window.
    record("inspect", ["windows": windows().map { w -> [String: Any] in
        ["role": role(w), "subrole": (attr(w, kAXSubroleAttribute) as? String) ?? "",
         "isSpike": isSpike(w), "sheets": children(w).filter { role($0) == kAXSheetRole }.count]
    }])
    let spikes = windows().filter(isSpike)
    guard spikes.count == 1, let spikeWin = spikes.first, let ta = textArea(spikeWin) else {
        finish("spike-window-not-unique")
    }
    guard let uuid = arg("--uuid") ?? matchUUID(spikeWin, stateFrames()) else { finish("spike-uuid-not-matched") }
    record("identify", ["uuid": uuid, "axText": text(spikeWin) ?? "", "fileText": readNote(uuid)?.string ?? "",
                        "fileAgeS": mtime(uuid).map { Date().timeIntervalSince($0) } as Any])

    func waitSave(_ since: Date, _ timeout: Double = 15) -> Int? {
        waitFor(timeout) { (mtime(uuid) ?? .distantPast) > since }.map { _ in ms(since) }
    }
    func rangedReplace(_ find: String, _ replacement: String) -> [String: Any] {
        guard isSpike(spikeWin) else { return ["skipped": "not spike window"] }
        let r = ((text(spikeWin) ?? "") as NSString).range(of: find)
        guard r.location != NSNotFound else { return ["skipped": "\(find) not found"] }
        let fb = frontmost()
        let sel = setRange(ta, r)
        let t = Date()
        let set = AXUIElementSetAttributeValue(ta, kAXSelectedTextAttribute as CFString, replacement as CFString)
        return ["selectRange": sel.rawValue, "setSelectedText": set.rawValue,
                "frontmostBefore": fb, "frontmostAfter": frontmost(),
                "saveLatencyMs": waitSave(t) as Any, "axText": text(spikeWin) ?? "",
                "runs": readNote(uuid).map(runs) ?? []]
    }

    // A. Does Stickies still save this note after our external file write in phase 1?
    record("stillSavingAfterExternalWrite", rangedReplace("delta", "DELTA"))

    // B. Activate Stickies through AX (NSRunningApplication.activate is refused for background apps).
    let origFront = NSWorkspace.shared.frontmostApplication
    let setFront = AXUIElementSetAttributeValue(app, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    _ = AXUIElementPerformAction(spikeWin, kAXRaiseAction as CFString)
    _ = AXUIElementSetAttributeValue(spikeWin, kAXMainAttribute as CFString, kCFBooleanTrue)
    _ = AXUIElementSetAttributeValue(ta, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    usleep(700_000)
    let focusOK = element(attr(app, kAXFocusedUIElementAttribute)).map { CFEqual($0, ta) } == true
        && frontmost() == "com.apple.Stickies" && isSpike(spikeWin)
    record("activate", ["setFrontmost": setFront.rawValue, "frontmost": frontmost(), "focusOnSpike": focusOK])

    var boldWord = "BETA2"
    if focusOK, let menuBar = element(attr(app, kAXMenuBarAttribute)), let boldItem = findMenuItem(menuBar, "Bold") {
        if ((text(spikeWin) ?? "") as NSString).range(of: boldWord).location == NSNotFound { boldWord = "beta" }
        let sel = setRange(ta, ((text(spikeWin) ?? "") as NSString).range(of: boldWord))
        let t = Date()
        let press = AXUIElementPerformAction(boldItem, kAXPressAction as CFString)
        record("boldWhileActive", ["word": boldWord, "selectRange": sel.rawValue, "press": press.rawValue,
                                   "saveLatencyMs": waitSave(t) as Any, "runs": readNote(uuid).map(runs) ?? []])

        // C. Real keystrokes, focus re-verified immediately before posting.
        let end = ((text(spikeWin) ?? "") as NSString).length
        _ = setRange(ta, NSRange(location: end, length: 0))
        usleep(200_000)
        if element(attr(app, kAXFocusedUIElementAttribute)).map({ CFEqual($0, ta) }) == true,
           frontmost() == "com.apple.Stickies", isSpike(spikeWin) {
            for _ in 0..<3 {
                CGEvent(keyboardEventSource: nil, virtualKey: 12, keyDown: true)?.post(tap: .cghidEventTap)
                CGEvent(keyboardEventSource: nil, virtualKey: 12, keyDown: false)?.post(tap: .cghidEventTap)
                usleep(150_000)
            }
            let t2 = Date()
            record("typing", ["saveLatencyMsAfterLastKey": waitSave(t2, 60) as Any,
                              "axTextEndsWithQQQ": text(spikeWin)?.hasSuffix("qqq") == true])
        } else {
            record("typing", ["skipped": "focus lost before typing"])
        }
    }

    // D. Hand focus back, then background ranged edits against a real bold run.
    if let o = origFront {
        _ = AXUIElementSetAttributeValue(AXUIElementCreateApplication(o.processIdentifier),
                                         kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    }
    usleep(500_000)
    record("bgReplaceOutsideBold", rangedReplace("GAMMA-EDITED", "GAMMA3"))
    record("bgReplaceInsideBold", rangedReplace(boldWord, "BOLDX"))

    // E. Close the spike note via its window close button; record any confirmation.
    var info: [String: Any] = [:]
    let before = windows()
    if isSpike(spikeWin), let closeBtn = element(attr(spikeWin, kAXCloseButtonAttribute)) {
        info["press"] = AXUIElementPerformAction(closeBtn, kAXPressAction as CFString).rawValue
        usleep(1_000_000)
        let sheet = children(spikeWin).first { role($0) == kAXSheetRole }
            ?? windows().first { w in !before.contains { CFEqual($0, w) } }
        if let sheet {
            let bs = buttons(sheet)
            info["dialogButtons"] = bs.map(title)
            info["dialogText"] = staticTexts(sheet)
            if let del = bs.first(where: { title($0).range(of: "delete|don.?t save", options: [.regularExpression, .caseInsensitive]) != nil }) {
                info["pressed"] = title(del)
                _ = AXUIElementPerformAction(del, kAXPressAction as CFString)
            }
        } else {
            info["dialog"] = false
        }
        info["fileRemovedMs"] = waitFor(10) { !noteUUIDs().contains(uuid) } as Any
        info["windowGone"] = !windows().contains { CFEqual($0, spikeWin) }
        info["stateStillListsUUID"] = stateFrames()[uuid] != nil
    } else {
        info["skipped"] = "close button not found"
    }
    record("close", info)
    info = [:]
    _ = waitFor(10) { stateFrames()[uuid] == nil }
    record("afterClose", ["stateListsUUID": stateFrames()[uuid] != nil, "fileExists": noteUUIDs().contains(uuid),
                          "frontmost": frontmost()])
    finish("done")
}
