import AppKit
import Automerge
import Foundation
import Testing
@testable import StickiesBridge

// MARK: - Helpers

let helvetica = NSFont(name: "Helvetica", size: 12)!
let boldHelvetica = NSFontManager.shared.convert(helvetica, toHaveTrait: .boldFontMask)

func attributed(_ parts: [(String, [NSAttributedString.Key: Any])]) -> NSAttributedString {
    let out = NSMutableAttributedString()
    for (text, attrs) in parts {
        var a = attrs
        if a[.font] == nil { a[.font] = helvetica }
        out.append(NSAttributedString(string: text, attributes: a))
    }
    return out
}

func plain(_ s: String) -> NoteContent {
    NoteMapper.content(from: attributed([(s, [:])]))
}

func text(_ doc: Document) -> String { (try? NoteDoc.content(doc).text) ?? "<unreadable>" }

// MARK: - NoteMapper

@Suite struct NoteMapperTests {
    @Test func mapsModeledFormatting() {
        let s = attributed([
            ("plain ", [:]),
            ("bold", [.font: boldHelvetica]),
            (" under", [.underlineStyle: NSUnderlineStyle.single.rawValue]),
            (" red", [.foregroundColor: NSColor(srgbRed: 1, green: 0, blue: 0, alpha: 1)]),
            (" big", [.font: NSFont(name: "Helvetica", size: 24)!]),
            (" mono", [.font: NSFont(name: "Menlo", size: 12)!]),
        ])
        let c = NoteMapper.content(from: s)
        #expect(c.baseFont == "Helvetica" && c.baseFontSize == 12)
        #expect(c.marks.contains(RichMark(start: 6, end: 10, name: "bold", value: .bool(true))))
        #expect(c.marks.contains(RichMark(start: 10, end: 16, name: "underline", value: .bool(true))))
        #expect(c.marks.contains(RichMark(start: 16, end: 20, name: "color", value: .string("#FF0000"))))
        #expect(c.marks.contains(RichMark(start: 20, end: 24, name: "fontSize", value: .number(24))))
        #expect(c.marks.contains(RichMark(start: 24, end: 29, name: "font", value: .string("Menlo"))))
        #expect(!c.marks.contains { $0.name == "color" && $0.value == .string("#000000") })
    }

    @Test func offsetsAreUnicodeScalars() {
        // 👩‍👩‍👧 is 5 scalars and 8 UTF-16 units; "é" here is 2 scalars (decomposed).
        let s = attributed([("👩‍👩‍👧 e\u{301} ", [:]), ("b", [.font: boldHelvetica])])
        let bold = NoteMapper.content(from: s).marks.first { $0.name == "bold" }!
        #expect(bold.start == 9 && bold.end == 10)
    }
}

// MARK: - Line-aware diff

@Suite struct LineDiffTests {
    func roundTrip(_ a: String, _ b: String) throws -> String {
        let doc = Document()
        let obj = try doc.putObject(obj: .ROOT, key: "text", ty: .Text)
        try doc.updateText(obj: obj, value: a)
        try lineAwareUpdate(doc, obj, to: b)
        return try doc.text(obj: obj)
    }

    @Test(arguments: [
        ("", "hello"), ("hello", ""), ("a\nb\nc", "a\nc"), ("a\nb\nc", "a\nB!\nc"),
        ("one\ntwo", "zero\none\ntwo\nthree"), ("x\n", "x\n\n"), ("e\u{301}\n", "\u{e9}\n"),
        ("👩‍👩‍👧 hi\n", "👩‍👩‍👧 hey\n"), ("no newline", "no newline\n"),
    ])
    func producesTheTargetText(pair: (String, String)) throws {
        let out = try roundTrip(pair.0, pair.1)
        #expect(Array(out.unicodeScalars) == Array(pair.1.unicodeScalars))
    }
}

// MARK: - Bridge

@Suite struct BridgeTests {
    let mac = "mac-device", meta = NoteDoc.Meta()

    @Test func keepsPhoneEditsMadeWhileTheAgentWasOff() throws {
        let doc = try NoteDoc.create(plain("Buy milk\nCall mom\nPay rent"), meta: meta, deviceId: mac)
        let base = doc.heads()
        let phone = try Document(doc.save())
        try lineAwareUpdate(phone, NoteDoc.textObj(phone), to: "Buy milk\nBuy eggs\nCall mom\nPay rent")
        try doc.merge(other: phone)

        _ = try Bridge.applyFromStickies(doc: doc, bridgeHeads: base, content: plain("Buy milk\nCall mom\nPay rent by Friday"), meta: meta, deviceId: mac)
        #expect(text(doc) == "Buy milk\nBuy eggs\nCall mom\nPay rent by Friday")
    }

    @Test func noChangeReturnsTheSameHeads() throws {
        let doc = try NoteDoc.create(plain("same"), meta: meta, deviceId: mac)
        let heads = doc.heads()
        #expect(try Bridge.applyFromStickies(doc: doc, bridgeHeads: heads, content: plain("same"), meta: meta, deviceId: mac) == heads)
        #expect(doc.heads() == heads)
    }

    @Test func appliesMacFormattingAndKeepsPhoneFormatting() throws {
        let doc = try NoteDoc.create(plain("hello world again"), meta: meta, deviceId: mac)
        let base = doc.heads()
        let phone = try Document(doc.save())
        try phone.mark(obj: NoteDoc.textObj(phone), start: 12, end: 17, expand: .after, name: "italic", value: .Boolean(true))
        try doc.merge(other: phone)

        // Stickies: the user bolded "world" (the file doesn't know about the phone's italic).
        let file = NoteMapper.content(from: attributed([("hello ", [:]), ("world", [.font: boldHelvetica]), (" again", [:])]))
        _ = try Bridge.applyFromStickies(doc: doc, bridgeHeads: base, content: file, meta: meta, deviceId: mac)
        let marks = try NoteDoc.content(doc).marks
        #expect(marks.contains(RichMark(start: 6, end: 11, name: "bold", value: .bool(true))))
        #expect(marks.contains(RichMark(start: 12, end: 17, name: "italic", value: .bool(true))))
    }

    @Test func removesFormattingTheUserRemoved() throws {
        let bolded = NoteMapper.content(from: attributed([("hello ", [:]), ("world", [.font: boldHelvetica])]))
        let doc = try NoteDoc.create(bolded, meta: meta, deviceId: mac)
        _ = try Bridge.applyFromStickies(doc: doc, bridgeHeads: doc.heads(), content: plain("hello world"), meta: meta, deviceId: mac)
        #expect(try NoteDoc.content(doc).marks.isEmpty)
    }

    @Test func recordsColorAndWindowChanges() throws {
        let doc = try NoteDoc.create(plain("x"), meta: meta, deviceId: mac)
        let blue = NoteDoc.Meta(color: .blue, colorRGBA: [0.678, 0.957, 1, 1], floating: true)
        _ = try Bridge.applyFromStickies(doc: doc, bridgeHeads: doc.heads(), content: plain("x"), meta: blue, deviceId: mac)
        #expect(NoteDoc.meta(doc) == blue)
    }

    @Test func survivesSaveAndLoad() throws {
        let doc = try NoteDoc.create(plain("persisted"), meta: meta, deviceId: mac)
        let base = doc.heads()
        let reloaded = try Document(doc.save())
        _ = try Bridge.applyFromStickies(doc: reloaded, bridgeHeads: base, content: plain("persisted!"), meta: meta, deviceId: mac)
        #expect(text(reloaded) == "persisted!")
    }
}

// MARK: - Reader

@Suite struct ReaderTests {
    @Test func readsNotesAndWindowStateFromADirectory() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("stickeez-reader-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let uuid = "11111111-2222-3333-4444-555555555555"
        let s = attributed([("Hello ", [:]), ("bold", [.font: boldHelvetica])])
        let wrapper = try s.fileWrapper(from: NSRange(location: 0, length: s.length), documentAttributes: [.documentType: NSAttributedString.DocumentType.rtfd])
        try wrapper.write(to: dir.appendingPathComponent("\(uuid).rtfd"), options: .atomic, originalContentsURL: nil)
        let state: [[String: Any]] = [[
            "UUID": uuid, "Frame": "{{10, 20}, {300, 200}}", "Floating": true, "Translucent": false,
            "StickyColor": ["Red": 0.678, "Green": 0.957, "Blue": 1.0, "Alpha": 1.0],
        ]]
        try PropertyListSerialization.data(fromPropertyList: state, format: .xml, options: 0)
            .write(to: dir.appendingPathComponent(".SavedStickiesState"))

        let reader = StickiesReader(directory: dir)
        let (notes, failures) = try reader.scan()
        #expect(failures.isEmpty)
        #expect(notes.count == 1)
        let note = notes[0]
        #expect(note.uuid == uuid)
        #expect(note.text.string == "Hello bold")
        #expect(note.window?.color == .blue)
        #expect(note.window?.floating == true)
        let first = note.contentHash
        #expect(try reader.read(uuid: uuid).contentHash == first)
    }
}
