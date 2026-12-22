import Automerge
import Foundation

/// The per-note Automerge document (plan §6.1):
/// `{ schemaVersion, text (with marks), color, colorRGBA, floating, translucent, collapsed,
///    baseFont, baseFontSize, attachments, updatedAt, updatedBy }`
public enum NoteDoc {
    public static let schemaVersion: Int64 = 1

    /// Window and appearance fields, compared and written as plain scalars.
    public struct Meta: Equatable, Sendable {
        public var color: StickyColor
        public var colorRGBA: [Double]
        public var floating: Bool
        public var translucent: Bool
        public var collapsed: Bool

        public init(color: StickyColor = .yellow, colorRGBA: [Double] = [], floating: Bool = false, translucent: Bool = false, collapsed: Bool = false) {
            self.color = color; self.colorRGBA = colorRGBA; self.floating = floating; self.translucent = translucent; self.collapsed = collapsed
        }

        public init(_ window: StickyWindowState?) {
            guard let w = window else { self.init(); return }
            self.init(color: w.color, colorRGBA: w.colorRGBA, floating: w.floating, translucent: w.translucent, collapsed: w.collapsed)
        }
    }

    /// A new note doc, created by the device that first sees the note. Only one device ever
    /// creates a given doc; everyone else loads it (two independent creations would conflict).
    public static func create(_ content: NoteContent, meta: Meta, deviceId: String, now: Date = Date()) throws -> Document {
        let doc = Document()
        try doc.put(obj: .ROOT, key: "schemaVersion", value: .Int(schemaVersion))
        let text = try doc.putObject(obj: .ROOT, key: "text", ty: .Text)
        _ = try doc.putObject(obj: .ROOT, key: "attachments", ty: .Map)
        try lineAwareUpdate(doc, text, to: content.text)
        try reconcileMarks(doc, text, want: content.marks)
        try writeMeta(doc, meta, content: content)
        try stamp(doc, deviceId: deviceId, now: now)
        return doc
    }

    public static func textObj(_ doc: Document) throws -> ObjId {
        guard case let .Object(id, .Text) = try doc.get(obj: .ROOT, key: "text") else {
            throw BridgeError.malformedDoc("no text object")
        }
        return id
    }

    /// Text and the modeled marks as they are in the doc now.
    public static func content(_ doc: Document) throws -> NoteContent {
        let obj = try textObj(doc)
        let marks = try doc.marks(obj: obj).compactMap { m -> RichMark? in
            guard MarkName.all.contains(m.name), let v = RichMark.Value(m.value) else { return nil }
            return RichMark(start: Int(m.start), end: Int(m.end), name: m.name, value: v)
        }
        return NoteContent(
            text: try doc.text(obj: obj),
            marks: marks.sorted { ($0.start, $0.name) < ($1.start, $1.name) },
            baseFont: string(doc, "baseFont") ?? "Helvetica",
            baseFontSize: double(doc, "baseFontSize") ?? 12
        )
    }

    public static func meta(_ doc: Document) -> Meta {
        var rgba: [Double] = []
        if case let .Object(list, .List)? = try? doc.get(obj: .ROOT, key: "colorRGBA") {
            rgba = (0..<doc.length(obj: list)).compactMap { i in
                if case let .Scalar(.F64(d))? = try? doc.get(obj: list, index: i) { return d }
                return nil
            }
        }
        return Meta(
            color: string(doc, "color").flatMap(StickyColor.init(rawValue:)) ?? .yellow,
            colorRGBA: rgba,
            floating: bool(doc, "floating") ?? false,
            translucent: bool(doc, "translucent") ?? false,
            collapsed: bool(doc, "collapsed") ?? false
        )
    }

    // MARK: Writing (used on forks by the bridge)

    /// Brings every modeled mark on `obj` to `want`, touching only the ranges that differ.
    static func reconcileMarks(_ doc: Document, _ obj: ObjId, want: [RichMark]) throws {
        let length = try doc.text(obj: obj).unicodeScalars.count
        guard length > 0 else { return }
        let have = try doc.marks(obj: obj)
        for name in MarkName.all {
            var tgt = [RichMark.Value?](repeating: nil, count: length)
            for m in want where m.name == name {
                for i in max(0, m.start)..<min(m.end, length) { tgt[i] = m.value }
            }
            try setMark(doc, obj, name, from: values(have, name, length), to: tgt)
        }
    }

    /// Three-way formatting merge for the bridge step. The text of `obj` has just been brought from
    /// `base` to the file's text by `edits`. A character takes the file's formatting where the user
    /// changed it in Stickies (it differs from `base`) or typed it there (it's new); everywhere
    /// else the doc keeps its own, which may hold formatting from the phone that Stickies hasn't
    /// got yet.
    static func mergeMarks(_ doc: Document, _ obj: ObjId, base: FileBase, edits: [TextEdit], file: NoteContent) throws {
        let length = file.length
        guard length > 0 else { return }
        let map = EditMap(oldLength: base.content.length, newLength: length, edits: edits)
        var unknown = [Bool](repeating: false, count: length)
        for r in base.unknownMarks {
            for i in max(0, r.lowerBound)..<min(r.upperBound, map.newIndex.count) {
                if let j = map.newIndex[i] { unknown[j] = true }
            }
        }
        let have = try doc.marks(obj: obj)
        for name in MarkName.all {
            let cur = values(have, name, length)
            let fileValues = file.values(name)
            var was = [RichMark.Value?](repeating: nil, count: length)
            for (i, v) in base.content.values(name).enumerated() {
                if let j = map.newIndex[i] { was[j] = v }
            }
            var tgt = cur
            for k in 0..<length {
                if map.inserted[k] || (!unknown[k] && fileValues[k] != was[k]) { tgt[k] = fileValues[k] }
            }
            try setMark(doc, obj, name, from: cur, to: tgt)
        }
    }

    private static func values(_ marks: [Mark], _ name: String, _ length: Int) -> [RichMark.Value?] {
        var out = [RichMark.Value?](repeating: nil, count: length)
        for m in marks where m.name == name {
            let v = RichMark.Value(m.value)
            for i in Int(m.start)..<min(Int(m.end), length) { out[i] = v }
        }
        return out
    }

    /// Marks the runs where `cur` and `tgt` differ.
    private static func setMark(_ doc: Document, _ obj: ObjId, _ name: String, from cur: [RichMark.Value?], to tgt: [RichMark.Value?]) throws {
        var i = 0
        while i < cur.count {
            guard cur[i] != tgt[i] else { i += 1; continue }
            let value = tgt[i]
            var j = i + 1
            while j < cur.count && cur[j] != tgt[j] && tgt[j] == value { j += 1 }
            try doc.mark(obj: obj, start: UInt64(i), end: UInt64(j), expand: value == nil ? .none : .after, name: name, value: value?.scalar ?? .Null)
            i = j
        }
    }

    /// Writes meta and base-font fields that differ; returns whether anything changed.
    @discardableResult
    static func writeMeta(_ doc: Document, _ meta: Meta, content: NoteContent) throws -> Bool {
        var changed = false
        func set(_ key: String, _ value: ScalarValue) throws {
            if case let .Scalar(current)? = try doc.get(obj: .ROOT, key: key), current == value { return }
            try doc.put(obj: .ROOT, key: key, value: value)
            changed = true
        }
        try set("color", .String(meta.color.rawValue))
        try set("floating", .Boolean(meta.floating))
        try set("translucent", .Boolean(meta.translucent))
        try set("collapsed", .Boolean(meta.collapsed))
        try set("baseFont", .String(content.baseFont))
        try set("baseFontSize", .F64(content.baseFontSize))
        if NoteDoc.meta(doc).colorRGBA != meta.colorRGBA {
            let list = try doc.putObject(obj: .ROOT, key: "colorRGBA", ty: .List)
            for (i, c) in meta.colorRGBA.enumerated() { try doc.insert(obj: list, index: UInt64(i), value: .F64(c)) }
            changed = true
        }
        return changed
    }

    static func stamp(_ doc: Document, deviceId: String, now: Date) throws {
        try doc.put(obj: .ROOT, key: "updatedAt", value: .Timestamp(now))
        try doc.put(obj: .ROOT, key: "updatedBy", value: .String(deviceId))
    }

    private static func string(_ doc: Document, _ key: String) -> String? {
        if case let .Scalar(.String(s))? = try? doc.get(obj: .ROOT, key: key) { return s }
        return nil
    }

    private static func bool(_ doc: Document, _ key: String) -> Bool? {
        if case let .Scalar(.Boolean(b))? = try? doc.get(obj: .ROOT, key: key) { return b }
        return nil
    }

    private static func double(_ doc: Document, _ key: String) -> Double? {
        if case let .Scalar(.F64(d))? = try? doc.get(obj: .ROOT, key: key) { return d }
        return nil
    }
}

public enum BridgeError: Error, Equatable {
    case malformedDoc(String)
}

extension RichMark.Value {
    init?(_ s: ScalarValue) {
        switch s {
        case let .Boolean(b): self = .bool(b)
        case let .String(str): self = .string(str)
        case let .F64(d): self = .number(d)
        case let .Int(i): self = .number(Double(i))
        case let .Uint(u): self = .number(Double(u))
        default: return nil
        }
    }

    var scalar: ScalarValue {
        switch self {
        case let .bool(b): return .Boolean(b)
        case let .string(s): return .String(s)
        case let .number(d): return .F64(d)
        }
    }
}
