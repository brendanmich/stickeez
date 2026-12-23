import AppKit
import Automerge
import Foundation
import StickeezCrypto
import StickiesBridge
import Testing
@testable import StickeezCore

/// A temporary Stickies folder, written the way Stickies writes it.
struct StickiesFolder {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("stickeez-stickies-\(UUID().uuidString)")
    var reader: StickiesReader { StickiesReader(directory: dir) }
    var app: SimulatedStickies { SimulatedStickies(directory: dir) }

    init() throws { try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true) }

    func put(_ uuid: String, _ text: NSAttributedString) throws {
        let url = dir.appendingPathComponent("\(uuid).rtfd")
        try? FileManager.default.removeItem(at: url)
        try text.fileWrapper(from: NSRange(location: 0, length: text.length), documentAttributes: [.documentType: NSAttributedString.DocumentType.rtfd])
            .write(to: url, options: .atomic, originalContentsURL: nil)
    }

    func put(_ uuid: String, _ text: String) throws {
        try put(uuid, NSAttributedString(string: text, attributes: [.font: NSFont(name: "Helvetica", size: 12)!]))
    }

    func text(_ uuid: String) throws -> NSAttributedString { try reader.read(uuid: uuid).text }
}

/// Edits note `uuid` the way the phone would, and returns the blob the server would send.
func phoneEdit(_ account: Account, _ engine: SyncEngine, _ uuid: String, seq: Int, _ edit: (Document, ObjId) throws -> Void) async throws -> ServerBlob {
    let docId = try await engine.indexEntries()[uuid]!.docId
    let phone = try Document(try await engine.doc(docId)!.save())
    let before = phone.heads()
    try edit(phone, try NoteDoc.textObj(phone))
    let changes = try phone.encodeChangesSince(heads: before)
    let ctx = V1.BlobContext(ak: account.ak, userId: account.userId, docId: docId, epoch: 1, kind: .changes)
    return ServerBlob(seq: seq, docId: docId, kind: .changes, epoch: 1, deviceId: "phone", ciphertext: Base64URL.encode(try V1.encryptBlob(ctx, changes)))
}

@Suite struct WriteBackTests {
    let account = Account()

    func setUp(_ folder: StickiesFolder, _ notes: [String: String]) async throws -> (SyncEngine, WriteBack, Paths) {
        let paths = tempPaths()
        let engine = try account.engine(paths)
        try await engine.createIndex(deviceName: "Test Mac", agreementPub: "pub")
        for (uuid, text) in notes { try folder.put(uuid, text) }
        _ = try await engine.ingest(try folder.reader.scan().notes)
        return (engine, WriteBack(reader: folder.reader, paths: paths), paths)
    }

    @Test func aPhoneEditIsWrittenIntoTheClosedStickiesOnceAndNotEchoed() async throws {
        let folder = try StickiesFolder()
        let (engine, writeBack, _) = try await setUp(folder, ["A": "Buy milk\nCall mom"])
        _ = try await engine.apply(try await phoneEdit(account, engine, "A", seq: 1) { doc, obj in
            try lineAwareUpdate(doc, obj, to: "Buy milk\nBuy eggs\nCall mom")
        })

        let r = try await writeBack.run(engine: engine)
        #expect(r.written == 1)
        #expect(try folder.text("A").string == "Buy milk\nBuy eggs\nCall mom")

        // The file changed, so the next scan reads it: it must come back as no change at all.
        let summary = try await engine.ingest(try folder.reader.scan().notes)
        #expect(summary.updated == 0)
        #expect(try await engine.noteText(uuid: "A") == "Buy milk\nBuy eggs\nCall mom")
        #expect(try await engine.pendingWrites().isEmpty)
    }

    @Test func nothingIsWrittenWhileStickiesRuns() async throws {
        let folder = try StickiesFolder()
        let (engine, writeBack, _) = try await setUp(folder, ["A": "one"])
        _ = try await engine.apply(try await phoneEdit(account, engine, "A", seq: 1) { doc, obj in
            try lineAwareUpdate(doc, obj, to: "one two")
        })
        await folder.app.launchInBackground()

        let r = try await writeBack.run(engine: engine)
        #expect(r.waiting == 1 && r.written == 0)
        #expect(try folder.text("A").string == "one")

        _ = await folder.app.quit(timeout: 1)
        #expect(try await writeBack.run(engine: engine).written == 1)
        #expect(try folder.text("A").string == "one two")
    }

    /// Plan §4 exit: the agent was off; the phone and Stickies both edited the note. Both edits
    /// end up in Stickies.
    @Test func editsOnBothSidesWhileTheAgentWasOffAreBothKept() async throws {
        let folder = try StickiesFolder()
        let (engine, writeBack, _) = try await setUp(folder, ["A": "Buy milk\nCall mom\nPay rent"])
        _ = try await engine.apply(try await phoneEdit(account, engine, "A", seq: 1) { doc, obj in
            try lineAwareUpdate(doc, obj, to: "Buy milk\nBuy eggs\nCall mom\nPay rent")
        })
        try folder.put("A", "Buy milk\nCall mom\nPay rent by Friday")

        _ = try await engine.ingest(try folder.reader.scan().notes)
        _ = try await writeBack.run(engine: engine)
        #expect(try folder.text("A").string == "Buy milk\nBuy eggs\nCall mom\nPay rent by Friday")
        #expect(try await engine.noteText(uuid: "A") == "Buy milk\nBuy eggs\nCall mom\nPay rent by Friday")
    }

    @Test func aFileChangedSinceTheLastScanIsNotOverwritten() async throws {
        let folder = try StickiesFolder()
        let (engine, writeBack, _) = try await setUp(folder, ["A": "one"])
        _ = try await engine.apply(try await phoneEdit(account, engine, "A", seq: 1) { doc, obj in
            try lineAwareUpdate(doc, obj, to: "one two")
        })
        try folder.put("A", "one, typed on the Mac")

        let r = try await writeBack.run(engine: engine)
        #expect(r.needsScan && r.written == 0)
        #expect(try folder.text("A").string == "one, typed on the Mac")
    }

    @Test func phoneFormattingIsWrittenAndKeepsTheRest() async throws {
        let folder = try StickiesFolder()
        let red = NSColor(srgbRed: 1, green: 0, blue: 0, alpha: 1)
        let (engine, writeBack, _) = try await setUp(folder, [:])
        try folder.put("A", NSAttributedString(string: "hello world", attributes: [.font: NSFont(name: "Helvetica", size: 12)!, .foregroundColor: red]))
        _ = try await engine.ingest(try folder.reader.scan().notes)
        _ = try await engine.apply(try await phoneEdit(account, engine, "A", seq: 1) { doc, obj in
            try doc.mark(obj: obj, start: 6, end: 11, expand: .after, name: "bold", value: .Boolean(true))
        })

        #expect(try await writeBack.run(engine: engine).written == 1)
        let written = NoteMapper.content(from: try folder.text("A"))
        #expect(written.marks.contains(RichMark(start: 6, end: 11, name: "bold", value: .bool(true))))
        #expect(written.marks.contains(RichMark(start: 0, end: 11, name: "color", value: .string("#FF0000"))))
    }

    @Test func dryRunWritesNothing() async throws {
        let folder = try StickiesFolder()
        let (engine, writeBack, paths) = try await setUp(folder, ["A": "one"])
        _ = try await engine.apply(try await phoneEdit(account, engine, "A", seq: 1) { doc, obj in
            try lineAwareUpdate(doc, obj, to: "one two")
        })
        FileManager.default.createFile(atPath: paths.dryRunFlag.path, contents: Data())

        #expect(try await writeBack.run(engine: engine).written == 0)
        #expect(try folder.text("A").string == "one")
        let log = try String(contentsOf: paths.logs.appendingPathComponent("writes.log"), encoding: .utf8)
        #expect(log.contains("dry run: would write A"))
        #expect(!log.contains("one two"))
    }

    /// What an Accessibility write records (the tests can't type into a real Stickies).
    func typedIn(_ engine: SyncEngine, _ plan: WritePlan) async {
        await engine.wrote(plan, base: plan.base.afterTextEdit(to: plan.target.text), snapshotHash: nil)
    }

    @Test func aTypedEditStickiesNeverSavedIsPlannedAgainNotDeleted() async throws {
        let folder = try StickiesFolder()
        let (engine, _, _) = try await setUp(folder, ["A": "Buy milk\nCall mom"])
        _ = try await engine.apply(try await phoneEdit(account, engine, "A", seq: 1) { doc, obj in
            try lineAwareUpdate(doc, obj, to: "Buy milk\nBuy eggs\nCall mom")
        })
        await typedIn(engine, try await engine.pendingWrites()[0])
        #expect(try await engine.pendingWrites().isEmpty) // waiting for Stickies to save it

        // Stickies quit without saving. Long after, the edit is planned again, from the old file.
        let again = try await engine.pendingWrites(now: Date().addingTimeInterval(60))
        #expect(again.count == 1 && again[0].base.content.text == "Buy milk\nCall mom")

        // And a later Mac edit never deletes the phone's line.
        try folder.put("A", "Buy milk\nCall mom today")
        _ = try await engine.ingest(try folder.reader.scan().notes)
        #expect(try await engine.noteText(uuid: "A") == "Buy milk\nBuy eggs\nCall mom today")
    }

    @Test func aTypedEditStickiesSavedIsNotReadBackAsAMacEdit() async throws {
        let folder = try StickiesFolder()
        let (engine, _, _) = try await setUp(folder, ["A": "one"])
        _ = try await engine.apply(try await phoneEdit(account, engine, "A", seq: 1) { doc, obj in
            try lineAwareUpdate(doc, obj, to: "one two")
        })
        await typedIn(engine, try await engine.pendingWrites()[0])
        try folder.put("A", "one two") // Stickies saves it
        #expect(try await engine.ingest(try folder.reader.scan().notes).updated == 0)
        #expect(try await engine.noteText(uuid: "A") == "one two")
        #expect(try await engine.pendingWrites(now: Date().addingTimeInterval(60)).isEmpty)
    }

    @Test func formattingATypedEditCouldNotCarryStillWaitsForStickiesToClose() async throws {
        let folder = try StickiesFolder()
        let (engine, writeBack, _) = try await setUp(folder, ["A": "one"])
        _ = try await engine.apply(try await phoneEdit(account, engine, "A", seq: 1) { doc, obj in
            try doc.spliceText(obj: obj, start: 3, delete: 0, value: " two")
            try doc.mark(obj: obj, start: 4, end: 7, expand: .after, name: "bold", value: .Boolean(true))
        })
        await typedIn(engine, try await engine.pendingWrites()[0])
        try folder.put("A", "one two") // Stickies saves the text, without the bold
        _ = try await engine.ingest(try folder.reader.scan().notes)

        let plans = try await engine.pendingWrites()
        #expect(plans.count == 1 && !plans[0].textChanged)
        #expect(try await writeBack.run(engine: engine).written == 1)
        #expect(NoteMapper.content(from: try folder.text("A")).marks.contains(RichMark(start: 4, end: 7, name: "bold", value: .bool(true))))
        #expect(try await engine.pendingWrites().isEmpty)
    }

    /// The agent stopped after writing the file but before saving its state.
    @Test func aWrittenFileIsNotReadBackAsAMacEditAfterACrash() async throws {
        let folder = try StickiesFolder()
        let (engine, _, _) = try await setUp(folder, ["A": "Buy milk"])
        _ = try await engine.apply(try await phoneEdit(account, engine, "A", seq: 1) { doc, obj in
            try lineAwareUpdate(doc, obj, to: "Buy milk\nBuy eggs")
        })
        try folder.put("A", "Buy milk\nBuy eggs") // written, state not recorded
        _ = try await engine.ingest(try folder.reader.scan().notes)
        #expect(try await engine.noteText(uuid: "A") == "Buy milk\nBuy eggs")
    }

    @Test func formattingWaitsAndSaysWhy() async throws {
        let folder = try StickiesFolder()
        let (engine, writeBack, _) = try await setUp(folder, ["A": "one"])
        _ = try await engine.apply(try await phoneEdit(account, engine, "A", seq: 1) { doc, obj in
            try doc.mark(obj: obj, start: 0, end: 3, expand: .after, name: "bold", value: .Boolean(true))
        })
        await folder.app.launchInBackground()
        let r = try await writeBack.run(engine: engine)
        #expect(r.waiting == 1 && r.reasons == [.formatting])
        _ = await folder.app.quit(timeout: 1)
    }

    @Test func aNoteWithAttachmentsNeverWaits() async throws {
        let folder = try StickiesFolder()
        let (engine, writeBack, _) = try await setUp(folder, ["A": "one"])
        FileManager.default.createFile(atPath: folder.dir.appendingPathComponent("A.rtfd/photo.png").path, contents: Data([0]))
        _ = try await engine.apply(try await phoneEdit(account, engine, "A", seq: 1) { doc, obj in
            try doc.mark(obj: obj, start: 0, end: 3, expand: .after, name: "bold", value: .Boolean(true))
        })
        await folder.app.launchInBackground()
        let r = try await writeBack.run(engine: engine)
        #expect(r.waiting == 0 && r.failed == 1)
        _ = await folder.app.quit(timeout: 1)
    }
}
