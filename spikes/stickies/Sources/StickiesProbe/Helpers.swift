// Drives the real Stickies app against ONE throwaway note it creates itself, identified by a
// random marker. It never edits a window whose text lacks the marker, and never records the
// content of any other note (only counts and frames).
// Usage: StickiesProbe --out <result.json>   (launch via `open` so TCC attributes it to this app)
import AppKit
import ApplicationServices
import Foundation

func arg(_ name: String) -> String? {
    let a = CommandLine.arguments
    guard let i = a.firstIndex(of: name), i + 1 < a.count else { return nil }
    return a[i + 1]
}

let marker = "STICKEEZ-SPIKE-" + String(UUID().uuidString.prefix(6))
let outPath = arg("--out") ?? "/dev/stdout"
var log: [String: Any] = ["marker": marker, "status": "running"]
var steps: [[String: Any]] = []

func flush() {
    log["steps"] = steps
    if let d = try? JSONSerialization.data(withJSONObject: log, options: [.prettyPrinted, .sortedKeys]) {
        try? d.write(to: URL(fileURLWithPath: outPath), options: .atomic)
    }
}
func record(_ name: String, _ data: [String: Any]) {
    var d = data
    d["step"] = name
    steps.append(d)
    flush()
}
func finish(_ status: String) -> Never {
    log["status"] = status
    flush()
    exit(0)
}
func ms(_ since: Date) -> Int { Int(Date().timeIntervalSince(since) * 1000) }

// MARK: - Files

let dir = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Containers/com.apple.Stickies/Data/Library/Stickies")
let stateURL = dir.appendingPathComponent(".SavedStickiesState")

func readDirWithTimeout(_ seconds: Double) -> String {
    let sem = DispatchSemaphore(value: 0)
    var status = "timeout (consent prompt pending?)"
    DispatchQueue.global().async {
        do {
            _ = try FileManager.default.contentsOfDirectory(atPath: dir.path)
            status = "ok"
        } catch {
            status = "denied: \((error as NSError).code)"
        }
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + seconds)
    return status
}

func noteUUIDs() -> Set<String> {
    let items = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
    return Set(items.filter { $0.hasSuffix(".rtfd") }.map { String($0.dropLast(5)) })
}
func mtime(_ uuid: String) -> Date? {
    let p = dir.appendingPathComponent("\(uuid).rtfd/TXT.rtf").path
    return (try? FileManager.default.attributesOfItem(atPath: p))?[.modificationDate] as? Date
}
func stateMtime() -> Date? {
    (try? FileManager.default.attributesOfItem(atPath: stateURL.path))?[.modificationDate] as? Date
}
func readNote(_ uuid: String) -> NSAttributedString? {
    try? NSAttributedString(url: dir.appendingPathComponent("\(uuid).rtfd"),
                            options: [.documentType: NSAttributedString.DocumentType.rtfd],
                            documentAttributes: nil)
}
/// Bold runs of the spike note only.
func runs(_ s: NSAttributedString) -> [[String: Any]] {
    var out: [[String: Any]] = []
    s.enumerateAttribute(.font, in: NSRange(location: 0, length: s.length)) { value, range, _ in
        let bold = (value as? NSFont).map { NSFontManager.shared.traits(of: $0).contains(.boldFontMask) } ?? false
        out.append(["text": (s.string as NSString).substring(with: range), "bold": bold])
    }
    return out
}
/// Polls until `cond` is true; returns elapsed ms or nil on timeout.
func waitFor(_ timeout: Double, _ cond: () -> Bool) -> Int? {
    let start = Date()
    while Date().timeIntervalSince(start) < timeout {
        if cond() { return ms(start) }
        usleep(50_000)
    }
    return nil
}

// MARK: - AX helpers

func attr(_ el: AXUIElement, _ name: String) -> AnyObject? {
    var v: AnyObject?
    return AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success ? v : nil
}
func element(_ v: AnyObject?) -> AXUIElement? {
    guard let v, CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
    return (v as! AXUIElement)
}
func children(_ el: AXUIElement) -> [AXUIElement] { (attr(el, kAXChildrenAttribute) as? [AXUIElement]) ?? [] }
func role(_ el: AXUIElement) -> String { (attr(el, kAXRoleAttribute) as? String) ?? "" }
func title(_ el: AXUIElement) -> String { (attr(el, kAXTitleAttribute) as? String) ?? "" }
func textArea(_ el: AXUIElement, depth: Int = 0) -> AXUIElement? {
    if role(el) == kAXTextAreaRole { return el }
    guard depth < 6 else { return nil }
    for c in children(el) { if let t = textArea(c, depth: depth + 1) { return t } }
    return nil
}
func text(_ win: AXUIElement) -> String? { textArea(win).flatMap { attr($0, kAXValueAttribute) as? String } }
func frame(_ el: AXUIElement) -> CGRect? {
    guard let p = attr(el, kAXPositionAttribute), let s = attr(el, kAXSizeAttribute) else { return nil }
    var pt = CGPoint.zero, sz = CGSize.zero
    AXValueGetValue(p as! AXValue, .cgPoint, &pt)
    AXValueGetValue(s as! AXValue, .cgSize, &sz)
    return CGRect(origin: pt, size: sz)
}
func findMenuItem(_ el: AXUIElement, _ wanted: String, depth: Int = 0) -> AXUIElement? {
    if role(el) == kAXMenuItemRole && title(el) == wanted { return el }
    guard depth < 4 else { return nil }
    for c in children(el) { if let m = findMenuItem(c, wanted, depth: depth + 1) { return m } }
    return nil
}
func setRange(_ ta: AXUIElement, _ r: NSRange) -> AXError {
    var cf = CFRange(location: r.location, length: r.length)
    return AXUIElementSetAttributeValue(ta, kAXSelectedTextRangeAttribute as CFString, AXValueCreate(.cfRange, &cf)!)
}
func frontmost() -> String { NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "?" }


// MARK: - Shared by phases

func stateFrames() -> [String: CGRect] {
    var out: [String: CGRect] = [:]
    if let data = try? Data(contentsOf: stateURL),
       let arr = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [[String: Any]] {
        for e in arr {
            if let u = e["UUID"] as? String, let f = e["Frame"] as? String { out[u] = NSRectFromString(f) }
        }
    }
    return out
}
/// AX frames are top-left origin; .SavedStickiesState frames are Cocoa bottom-left.
func matchUUID(_ w: AXUIElement, _ frames: [String: CGRect]) -> String? {
    guard let f = frame(w) else { return nil }
    let cocoaY = (NSScreen.screens.first?.frame.height ?? 0) - f.origin.y - f.height
    return frames.first { _, s in
        abs(s.origin.x - f.origin.x) < 2 && abs(s.origin.y - cocoaY) < 2 &&
            abs(s.width - f.width) < 2 && abs(s.height - f.height) < 2
    }?.key
}
func staticTexts(_ el: AXUIElement, depth: Int = 0) -> [String] {
    var out: [String] = []
    if role(el) == kAXStaticTextRole, let v = attr(el, kAXValueAttribute) as? String { out.append(v) }
    if depth < 4 { for c in children(el) { out += staticTexts(c, depth: depth + 1) } }
    return out
}
func buttons(_ el: AXUIElement, depth: Int = 0) -> [AXUIElement] {
    var out: [AXUIElement] = role(el) == kAXButtonRole ? [el] : []
    if depth < 4 { for c in children(el) { out += buttons(c, depth: depth + 1) } }
    return out
}
