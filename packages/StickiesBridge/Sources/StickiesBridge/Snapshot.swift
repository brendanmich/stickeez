import AppKit
import CryptoKit
import Foundation

/// The six Stickies colors. Stickies stores RGBA; we map to the nearest preset and keep the raw
/// value so the exact color can be written back.
public enum StickyColor: String, Codable, CaseIterable, Sendable {
    case yellow, blue, green, pink, purple, gray

    /// Approximate preset values (sRGB) used only to find the nearest name.
    static let presets: [(StickyColor, (Double, Double, Double))] = [
        (.yellow, (0.996, 0.957, 0.612)),
        (.blue, (0.678, 0.957, 1.000)),
        (.green, (0.698, 1.000, 0.631)),
        (.pink, (1.000, 0.780, 0.780)),
        (.purple, (0.714, 0.792, 1.000)),
        (.gray, (0.933, 0.933, 0.933)),
    ]

    public static func nearest(red r: Double, green g: Double, blue b: Double) -> StickyColor {
        presets.min { a, b2 in dist(a.1, (r, g, b)) < dist(b2.1, (r, g, b)) }!.0
    }

    private static func dist(_ a: (Double, Double, Double), _ b: (Double, Double, Double)) -> Double {
        (a.0 - b.0) * (a.0 - b.0) + (a.1 - b.1) * (a.1 - b.1) + (a.2 - b.2) * (a.2 - b.2)
    }
}

/// Window state from `.SavedStickiesState`. It can lag behind the note files (ADR 0002, finding 7).
public struct StickyWindowState: Codable, Equatable, Sendable {
    public var frame: String            // Cocoa coordinates, e.g. "{{1, 69}, {422, 1010}}"
    public var colorRGBA: [Double]      // StickyColor components
    public var floating: Bool
    public var translucent: Bool
    public var collapsed: Bool
    /// Position in the state file (stacking order).
    public var order: Int

    public init(frame: String, colorRGBA: [Double], floating: Bool, translucent: Bool, collapsed: Bool, order: Int) {
        self.frame = frame; self.colorRGBA = colorRGBA; self.floating = floating
        self.translucent = translucent; self.collapsed = collapsed; self.order = order
    }

    public var color: StickyColor {
        colorRGBA.count >= 3 ? StickyColor.nearest(red: colorRGBA[0], green: colorRGBA[1], blue: colorRGBA[2]) : .yellow
    }
}

/// One sticky as found on disk.
public struct StickySnapshot: Sendable {
    public let uuid: String
    public let text: NSAttributedString
    public let rtfData: Data
    /// Nil when the state file doesn't list this note (yet).
    public let window: StickyWindowState?
    public let modified: Date

    public init(uuid: String, text: NSAttributedString, rtfData: Data, window: StickyWindowState?, modified: Date) {
        self.uuid = uuid; self.text = text; self.rtfData = rtfData; self.window = window; self.modified = modified
    }

    /// Changes whenever the note's content or window state changes; used to skip unchanged notes.
    public var contentHash: String {
        var h = SHA256()
        h.update(data: rtfData)
        if let window, let state = try? JSONEncoder.sorted.encode(window) { h.update(data: state) }
        return h.finalize().map { String(format: "%02x", $0) }.joined()
    }
}

extension JSONEncoder {
    static let sorted: JSONEncoder = {
        let e = JSONEncoder()
        e.outputFormatting = .sortedKeys
        return e
    }()
}

// NSAttributedString is immutable here and only read; safe to send.
extension NSAttributedString: @retroactive @unchecked Sendable {}
