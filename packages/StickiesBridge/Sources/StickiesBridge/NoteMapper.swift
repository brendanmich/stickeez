import AppKit
import Foundation

/// A formatting mark over `[start, end)`, in Unicode-scalar offsets (Automerge's default text
/// encoding for loaded documents; ADR 0003).
public struct RichMark: Equatable, Hashable, Sendable {
    public enum Value: Equatable, Hashable, Sendable {
        case bool(Bool)
        case string(String)
        case number(Double)
    }

    public var start: Int
    public var end: Int
    public var name: String
    public var value: Value

    public init(start: Int, end: Int, name: String, value: Value) {
        self.start = start; self.end = end; self.name = name; self.value = value
    }
}

/// Note text plus formatting, independent of AppKit.
public struct NoteContent: Equatable, Sendable {
    public var text: String
    public var marks: [RichMark]
    /// The font most of the note uses; runs in other fonts or sizes get `font` / `fontSize` marks.
    public var baseFont: String
    public var baseFontSize: Double

    public init(text: String, marks: [RichMark], baseFont: String, baseFontSize: Double) {
        self.text = text; self.marks = marks; self.baseFont = baseFont; self.baseFontSize = baseFontSize
    }
}

/// The marks stickeez models (plan §6.2). Anything else in the RTF is left alone on the Mac.
public enum MarkName {
    public static let bold = "bold", italic = "italic", underline = "underline", strikethrough = "strikethrough"
    public static let color = "color", fontSize = "fontSize", font = "font"
    public static let all = [bold, italic, underline, strikethrough, color, fontSize, font]
}

public enum NoteMapper {
    public static func content(from attributed: NSAttributedString) -> NoteContent {
        let text = attributed.string
        let scalarAt = scalarOffsets(text)
        let full = NSRange(location: 0, length: attributed.length)

        // The dominant font, by number of characters.
        var fontWeight: [String: Int] = [:], sizeWeight: [Double: Int] = [:]
        attributed.enumerateAttribute(.font, in: full) { value, range, _ in
            guard let font = value as? NSFont else { return }
            fontWeight[font.familyName ?? font.fontName, default: 0] += range.length
            sizeWeight[Double(font.pointSize), default: 0] += range.length
        }
        let baseFont = fontWeight.max { $0.value < $1.value }?.key ?? "Helvetica"
        let baseSize = sizeWeight.max { $0.value < $1.value }?.key ?? 12

        var marks: [RichMark] = []
        func add(_ range: NSRange, _ name: String, _ value: RichMark.Value) {
            let start = scalarAt[range.location], end = scalarAt[range.location + range.length]
            guard start < end else { return }
            // Merge with an adjacent run of the same mark and value.
            if let last = marks.last, last.name == name, last.value == value, last.end == start {
                marks[marks.count - 1].end = end
            } else {
                marks.append(RichMark(start: start, end: end, name: name, value: value))
            }
        }

        attributed.enumerateAttributes(in: full) { attrs, range, _ in
            if let font = attrs[.font] as? NSFont {
                let traits = NSFontManager.shared.traits(of: font)
                if traits.contains(.boldFontMask) { add(range, MarkName.bold, .bool(true)) }
                if traits.contains(.italicFontMask) { add(range, MarkName.italic, .bool(true)) }
                let family = font.familyName ?? font.fontName
                if family != baseFont { add(range, MarkName.font, .string(family)) }
                if Double(font.pointSize) != baseSize { add(range, MarkName.fontSize, .number(Double(font.pointSize))) }
            }
            if let u = attrs[.underlineStyle] as? Int, u != 0 { add(range, MarkName.underline, .bool(true)) }
            if let s = attrs[.strikethroughStyle] as? Int, s != 0 { add(range, MarkName.strikethrough, .bool(true)) }
            if let color = attrs[.foregroundColor] as? NSColor, let hex = hexColor(color), hex != "#000000" {
                add(range, MarkName.color, .string(hex))
            }
        }
        // Group by name so equal adjacent runs separated by another mark's run still merge.
        let merged = Dictionary(grouping: marks, by: \.name).flatMap { _, runs in mergeRuns(runs.sorted { $0.start < $1.start }) }
        return NoteContent(text: text, marks: merged.sorted { ($0.start, $0.name) < ($1.start, $1.name) }, baseFont: baseFont, baseFontSize: baseSize)
    }

    /// Unicode-scalar offset for every UTF-16 offset of `s` (length utf16.count + 1).
    public static func scalarOffsets(_ s: String) -> [Int] {
        var out = [Int]()
        out.reserveCapacity(s.utf16.count + 1)
        var scalar = 0
        for u in s.unicodeScalars {
            for _ in 0..<u.utf16.count { out.append(scalar) }
            scalar += 1
        }
        out.append(scalar)
        return out
    }

    static func mergeRuns(_ runs: [RichMark]) -> [RichMark] {
        var out: [RichMark] = []
        for r in runs {
            if let last = out.last, last.value == r.value, last.end >= r.start {
                out[out.count - 1].end = max(last.end, r.end)
            } else {
                out.append(r)
            }
        }
        return out
    }

    static func hexColor(_ color: NSColor) -> String? {
        guard let c = color.usingColorSpace(.sRGB) else { return nil }
        let v = [c.redComponent, c.greenComponent, c.blueComponent].map { Int(($0 * 255).rounded()).clamped(to: 0...255) }
        return String(format: "#%02X%02X%02X", v[0], v[1], v[2])
    }
}

extension Comparable {
    func clamped(to r: ClosedRange<Self>) -> Self { min(max(self, r.lowerBound), r.upperBound) }
}
