import AppKit
import Foundation

/// A formatting mark over `[start, end)`, in Unicode-scalar offsets (Automerge's default text
/// encoding for loaded documents; ADR 0003).
public struct RichMark: Codable, Equatable, Hashable, Sendable {
    public enum Value: Codable, Equatable, Hashable, Sendable {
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
public struct NoteContent: Codable, Equatable, Sendable {
    public var text: String
    public var marks: [RichMark]
    /// The font most of the note uses; runs in other fonts or sizes get `font` / `fontSize` marks.
    public var baseFont: String
    public var baseFontSize: Double

    public init(text: String, marks: [RichMark], baseFont: String, baseFontSize: Double) {
        self.text = text; self.marks = marks; self.baseFont = baseFont; self.baseFontSize = baseFontSize
    }

    /// Length in Unicode scalars, the unit of every offset here.
    public var length: Int { text.unicodeScalars.count }

    /// The value of mark `name` at each scalar offset (nil where it isn't set).
    public func values(_ name: String) -> [RichMark.Value?] {
        var out = [RichMark.Value?](repeating: nil, count: length)
        for m in marks where m.name == name {
            for i in max(0, m.start)..<min(m.end, out.count) { out[i] = m.value }
        }
        return out
    }

    /// Same text and the same formatting on every character (however the runs are split).
    public func sameContent(as other: NoteContent) -> Bool {
        text.unicodeScalars.elementsEqual(other.text.unicodeScalars) && sameFormatting(as: other)
    }

    /// The same formatting on every character. Only meaningful for texts of the same length.
    public func sameFormatting(as other: NoteContent) -> Bool {
        MarkName.all.allSatisfy { values($0) == other.values($0) }
    }
}

/// What a Stickies file holds, as far as this Mac knows: the note as last read from the file, or
/// as last written into it. The bridge compares the file against this to find the user's own
/// edits in Stickies (plan §4.3).
public struct FileBase: Codable, Equatable, Sendable {
    public var content: NoteContent
    /// Scalar ranges whose formatting in the file isn't known: text this Mac typed into Stickies
    /// through Accessibility, which takes the formatting of its neighbours (ADR 0002, finding 11).
    /// Formatting there is never read back as an edit.
    public var unknownMarks: [Range<Int>]

    public init(content: NoteContent, unknownMarks: [Range<Int>] = []) {
        self.content = content; self.unknownMarks = unknownMarks
    }

    /// What the file holds after its text is changed to `text` in Stickies: the formatting moves
    /// with the text, and the new text's formatting isn't known.
    public func afterTextEdit(to text: String) -> FileBase {
        let edits = lineAwareEdits(from: content.text, to: text)
        let newLength = text.unicodeScalars.count
        let map = EditMap(oldLength: content.length, newLength: newLength, edits: edits)
        var marks: [RichMark] = []
        for name in MarkName.all {
            var moved = [RichMark.Value?](repeating: nil, count: newLength)
            for (i, v) in content.values(name).enumerated() { if let j = map.newIndex[i] { moved[j] = v } }
            var i = 0
            while i < newLength {
                guard let v = moved[i] else { i += 1; continue }
                var j = i + 1
                while j < newLength && moved[j] == v { j += 1 }
                marks.append(RichMark(start: i, end: j, name: name, value: v))
                i = j
            }
        }
        var unknown: [Range<Int>] = []
        for r in unknownMarks {
            let kept = (max(0, r.lowerBound)..<min(r.upperBound, map.newIndex.count)).compactMap { map.newIndex[$0] }
            if let lo = kept.min(), let hi = kept.max() { unknown.append(lo..<(hi + 1)) }
        }
        var k = 0
        while k < newLength {
            guard map.inserted[k] else { k += 1; continue }
            var e = k + 1
            while e < newLength && map.inserted[e] { e += 1 }
            unknown.append(k..<e)
            k = e
        }
        var next = content
        next.text = text
        next.marks = marks.sorted { ($0.start, $0.name) < ($1.start, $1.name) }
        return FileBase(content: next, unknownMarks: unknown)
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
