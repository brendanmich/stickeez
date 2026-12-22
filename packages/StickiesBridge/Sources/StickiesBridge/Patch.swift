import AppKit
import Foundation

/// Brings a note's attributed text to a target `NoteContent` with as small a change as possible,
/// so the attributes Stickeez doesn't model stay where they are (plan §6.2).
public enum StickiesPatch {
    /// `attributed` with its text changed to `target.text`: line-aware edits, where new text takes
    /// the formatting of the text it joins, as typing in Stickies does (ADR 0002, finding 11).
    /// With `formatting`, every modeled mark is then brought to `target`'s as well.
    public static func apply(to attributed: NSAttributedString, target: NoteContent, formatting: Bool) -> NSAttributedString {
        let m = NSMutableAttributedString(attributedString: attributed)
        if m.length == 0 {
            let font = NSFont(name: target.baseFont, size: target.baseFontSize)
                ?? NSFontManager.shared.font(withFamily: target.baseFont, traits: [], weight: 5, size: target.baseFontSize)
                ?? NSFont.systemFont(ofSize: target.baseFontSize)
            m.setAttributedString(NSAttributedString(string: target.text, attributes: [.font: font]))
        } else {
            let old = m.string
            let u16 = utf16Offsets(old)
            for e in lineAwareEdits(from: old, to: target.text).reversed() {
                var insert = String.UnicodeScalarView()
                insert.append(contentsOf: e.insert)
                let range = NSRange(location: u16[e.start], length: u16[e.start + e.delete] - u16[e.start])
                m.replaceCharacters(in: range, with: String(insert))
            }
        }
        if formatting { applyFormatting(m, target) }
        return m
    }

    /// UTF-16 offset of every scalar offset of `s` (length scalars + 1).
    public static func utf16Offsets(_ s: String) -> [Int] {
        var out = [Int]()
        out.reserveCapacity(s.unicodeScalars.count + 1)
        var u = 0
        for scalar in s.unicodeScalars {
            out.append(u)
            u += scalar.utf16.count
        }
        out.append(u)
        return out
    }

    // MARK: Formatting

    private static let order = [MarkName.font, MarkName.fontSize, MarkName.bold, MarkName.italic,
                                MarkName.underline, MarkName.strikethrough, MarkName.color]

    private static func applyFormatting(_ m: NSMutableAttributedString, _ target: NoteContent) {
        let u16 = utf16Offsets(m.string)
        let length = u16.count - 1
        for name in order {
            let cur = values(m, name, target, u16)
            var want = target.values(name)
            if want.count != length { want = Array(want.prefix(length)) + Array(repeating: nil, count: max(0, length - want.count)) }
            var i = 0
            while i < length {
                guard cur[i] != want[i] else { i += 1; continue }
                var j = i + 1
                while j < length && cur[j] != want[j] && want[j] == want[i] { j += 1 }
                set(m, name, want[i], NSRange(location: u16[i], length: u16[j] - u16[i]), target)
                i = j
            }
        }
    }

    /// The value of mark `name` on each scalar of `m`, read the way `NoteMapper` reads it but
    /// against `target`'s base font, so the two compare.
    private static func values(_ m: NSAttributedString, _ name: String, _ target: NoteContent, _ u16: [Int]) -> [RichMark.Value?] {
        var scalarAt = [Int](repeating: 0, count: m.length + 1)
        for (s, u) in u16.enumerated() where u <= m.length { scalarAt[u] = s }
        var out = [RichMark.Value?](repeating: nil, count: u16.count - 1)
        m.enumerateAttributes(in: NSRange(location: 0, length: m.length)) { attrs, range, _ in
            var v: RichMark.Value?
            let font = attrs[.font] as? NSFont
            switch name {
            case MarkName.bold:
                if let font, NSFontManager.shared.traits(of: font).contains(.boldFontMask) { v = .bool(true) }
            case MarkName.italic:
                if let font, NSFontManager.shared.traits(of: font).contains(.italicFontMask) { v = .bool(true) }
            case MarkName.font:
                if let font, (font.familyName ?? font.fontName) != target.baseFont { v = .string(font.familyName ?? font.fontName) }
            case MarkName.fontSize:
                if let font, Double(font.pointSize) != target.baseFontSize { v = .number(Double(font.pointSize)) }
            case MarkName.underline:
                if let u = attrs[.underlineStyle] as? Int, u != 0 { v = .bool(true) }
            case MarkName.strikethrough:
                if let s = attrs[.strikethroughStyle] as? Int, s != 0 { v = .bool(true) }
            case MarkName.color:
                if let c = attrs[.foregroundColor] as? NSColor, let hex = NoteMapper.hexColor(c), hex != "#000000" { v = .string(hex) }
            default: break
            }
            guard let v else { return }
            for s in scalarAt[range.location]..<scalarAt[range.location + range.length] { out[s] = v }
        }
        return out
    }

    private static func set(_ m: NSMutableAttributedString, _ name: String, _ value: RichMark.Value?, _ range: NSRange, _ target: NoteContent) {
        let fm = NSFontManager.shared
        func convertFonts(_ f: (NSFont) -> NSFont) {
            m.enumerateAttribute(.font, in: range) { font, r, _ in
                let font = font as? NSFont ?? NSFont(name: target.baseFont, size: target.baseFontSize) ?? NSFont.systemFont(ofSize: target.baseFontSize)
                m.addAttribute(.font, value: f(font), range: r)
            }
        }
        switch (name, value) {
        case (MarkName.bold, .bool(true)?): convertFonts { fm.convert($0, toHaveTrait: .boldFontMask) }
        case (MarkName.bold, _): convertFonts { fm.convert($0, toNotHaveTrait: .boldFontMask) }
        case (MarkName.italic, .bool(true)?): convertFonts { fm.convert($0, toHaveTrait: .italicFontMask) }
        case (MarkName.italic, _): convertFonts { fm.convert($0, toNotHaveTrait: .italicFontMask) }
        case let (MarkName.font, .string(family)?): convertFonts { fm.convert($0, toFamily: family) }
        case (MarkName.font, _): convertFonts { fm.convert($0, toFamily: target.baseFont) }
        case let (MarkName.fontSize, .number(size)?): convertFonts { fm.convert($0, toSize: CGFloat(size)) }
        case (MarkName.fontSize, _): convertFonts { fm.convert($0, toSize: CGFloat(target.baseFontSize)) }
        case (MarkName.underline, .bool(true)?): m.addAttribute(.underlineStyle, value: NSUnderlineStyle.single.rawValue, range: range)
        case (MarkName.underline, _): m.removeAttribute(.underlineStyle, range: range)
        case (MarkName.strikethrough, .bool(true)?): m.addAttribute(.strikethroughStyle, value: NSUnderlineStyle.single.rawValue, range: range)
        case (MarkName.strikethrough, _): m.removeAttribute(.strikethroughStyle, range: range)
        case let (MarkName.color, .string(hex)?):
            if let c = color(hex) { m.addAttribute(.foregroundColor, value: c, range: range) }
        case (MarkName.color, _): m.removeAttribute(.foregroundColor, range: range)
        default: break
        }
    }

    static func color(_ hex: String) -> NSColor? {
        guard hex.count == 7, hex.hasPrefix("#"), let v = Int(hex.dropFirst(), radix: 16) else { return nil }
        return NSColor(srgbRed: CGFloat((v >> 16) & 0xFF) / 255, green: CGFloat((v >> 8) & 0xFF) / 255, blue: CGFloat(v & 0xFF) / 255, alpha: 1)
    }
}
