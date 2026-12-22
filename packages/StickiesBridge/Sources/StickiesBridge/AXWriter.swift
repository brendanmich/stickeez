import AppKit
import ApplicationServices
import Foundation

/// Text edits into a running Stickies through the Accessibility API, without bringing it to the
/// front (plan §4.4 A, ADR 0002 findings 2, 5 and 11): select the changed range, then replace the
/// selected text. Never sets the whole value, which would drop the formatting.
public struct StickiesAccessibility: Sendable {
    public enum Outcome: Equatable, Sendable {
        case written
        /// Not now; try again later (the reason is for logs and never holds note text).
        case deferred(String)
        case failed(String)
    }

    /// Wait this long after the user's last keystroke before editing the note they're in.
    public static let typingPause: TimeInterval = 1.5

    public init() {}

    public static var isTrusted: Bool { AXIsProcessTrusted() }

    /// Seconds since the last keyboard or mouse input anywhere.
    public static var secondsSinceInput: TimeInterval {
        CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!)
    }

    /// Replaces the text of note `uuid` (whose window is at `frame`, from `.SavedStickiesState`)
    /// from `current`, what Stickies last saved, to `target`. Defers if the window holds unsaved
    /// edits, or if the user is typing in it.
    public func replaceText(uuid: String, frame: String?, current: String, target: String) -> Outcome {
        guard Self.isTrusted else { return .deferred("no Accessibility permission") }
        guard let pid = RealStickies().pid else { return .deferred("Stickies isn't running") }
        let app = AXUIElementCreateApplication(pid)
        let windows = (attr(app, kAXWindowsAttribute) as? [AXUIElement]) ?? []
        guard let window = match(windows, frame: frame, text: current), let area = textArea(window) else {
            return .deferred("window not found")
        }
        guard let value = attr(area, kAXValueAttribute) as? String else { return .failed("unreadable") }
        // Typed but not saved yet: Stickies saves shortly, the bridge merges it, then this runs again.
        guard value == current else { return .deferred("unsaved edits in Stickies") }

        let focused = element(attr(app, kAXFocusedWindowAttribute)).map { CFEqual($0, window) } ?? false
        let frontmost = NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
        if focused && frontmost && Self.secondsSinceInput < Self.typingPause { return .deferred("typing") }
        let selection = focused ? selectedRange(area) : nil

        let u16 = StickiesPatch.utf16Offsets(current)
        let scalars = Array(current.unicodeScalars)
        let edits = lineAwareEdits(from: current, to: target)
        // Last to first, so each edit's offsets still hold when it's made.
        var applied: [TextEdit] = []
        for e in edits.reversed() {
            guard replace(area, from: u16[e.start], length: u16[e.start + e.delete] - u16[e.start], with: string(e.insert)) else {
                // Never leave half the edit in Stickies: its next save would read as the user's own
                // edit, made before the rest. Undo the applied ones, lowest (last applied) first.
                for a in applied.reversed() {
                    let typed = a.insert.reduce(0) { $0 + $1.utf16.count }
                    guard replace(area, from: u16[a.start], length: typed, with: string(scalars[a.start ..< a.start + a.delete])) else {
                        return .failed("edit refused, and couldn't undo it")
                    }
                }
                return .failed("edit refused")
            }
            applied.append(e)
        }
        if var sel = selection {
            sel.location = mapLocation(sel.location, edits, u16)
            _ = AXUIElementSetAttributeValue(area, kAXSelectedTextRangeAttribute as CFString, AXValueCreate(.cfRange, &sel)!)
        }
        // Every edit went in. If the text differs now, the user typed meanwhile: Stickies holds
        // `target` plus that, and the next save brings in just their typing.
        return .written
    }

    private func replace(_ area: AXUIElement, from location: Int, length: Int, with text: String) -> Bool {
        var range = CFRange(location: location, length: length)
        return AXUIElementSetAttributeValue(area, kAXSelectedTextRangeAttribute as CFString, AXValueCreate(.cfRange, &range)!) == .success
            && AXUIElementSetAttributeValue(area, kAXSelectedTextAttribute as CFString, text as CFString) == .success
    }

    private func string<S: Sequence>(_ s: S) -> String where S.Element == Unicode.Scalar {
        var v = String.UnicodeScalarView()
        v.append(contentsOf: s)
        return String(v)
    }

    /// The window whose frame matches the state file's (ADR 0002, finding 5), or else the only
    /// one showing `text`.
    func match(_ windows: [AXUIElement], frame: String?, text: String) -> AXUIElement? {
        if let frame {
            let s = NSRectFromString(frame)
            let screenHeight = CGDisplayBounds(CGMainDisplayID()).height
            let hit = windows.filter { w in
                guard let f = self.frame(w) else { return false }
                let cocoaY = screenHeight - f.origin.y - f.height
                return abs(s.origin.x - f.origin.x) < 2 && abs(s.origin.y - cocoaY) < 2 && abs(s.width - f.width) < 2 && abs(s.height - f.height) < 2
            }
            if hit.count == 1 { return hit[0] }
        }
        let byText = windows.filter { w in textArea(w).flatMap { attr($0, kAXValueAttribute) as? String } == text }
        return byText.count == 1 ? byText[0] : nil
    }

    /// Where a UTF-16 location ends up after `edits` (scalar offsets; `u16` maps them).
    func mapLocation(_ loc: Int, _ edits: [TextEdit], _ u16: [Int]) -> Int {
        var delta = 0
        for e in edits {
            let start = u16[e.start], end = u16[e.start + e.delete]
            let inserted = e.insert.reduce(0) { $0 + $1.utf16.count }
            if loc >= end { delta += inserted - (end - start) } else if loc > start { return start + delta + inserted }
            else { break }
        }
        return loc + delta
    }

    // MARK: AX helpers

    private func attr(_ el: AXUIElement, _ name: String) -> AnyObject? {
        var v: AnyObject?
        return AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success ? v : nil
    }

    private func element(_ v: AnyObject?) -> AXUIElement? {
        guard let v, CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
        return (v as! AXUIElement)
    }

    private func textArea(_ el: AXUIElement, depth: Int = 0) -> AXUIElement? {
        if (attr(el, kAXRoleAttribute) as? String) == kAXTextAreaRole { return el }
        guard depth < 6 else { return nil }
        for c in (attr(el, kAXChildrenAttribute) as? [AXUIElement]) ?? [] {
            if let t = textArea(c, depth: depth + 1) { return t }
        }
        return nil
    }

    private func frame(_ el: AXUIElement) -> CGRect? {
        guard let p = attr(el, kAXPositionAttribute), let s = attr(el, kAXSizeAttribute) else { return nil }
        var pt = CGPoint.zero, sz = CGSize.zero
        AXValueGetValue(p as! AXValue, .cgPoint, &pt)
        AXValueGetValue(s as! AXValue, .cgSize, &sz)
        return CGRect(origin: pt, size: sz)
    }

    private func selectedRange(_ area: AXUIElement) -> CFRange? {
        guard let v = attr(area, kAXSelectedTextRangeAttribute) else { return nil }
        var r = CFRange()
        return AXValueGetValue(v as! AXValue, .cfRange, &r) ? r : nil
    }
}
