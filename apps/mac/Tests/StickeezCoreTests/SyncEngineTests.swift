import AppKit
import Automerge
import Foundation
import StickeezCrypto
import StickiesBridge
import Testing
@testable import StickeezCore

// MARK: - Helpers

func tempPaths() -> Paths {
    Paths(root: FileManager.default.temporaryDirectory.appendingPathComponent("stickeez-core-\(UUID().uuidString)"))
}

func snapshot(_ uuid: String, _ text: String, order: Int = 0) -> StickySnapshot {
    let s = NSAttributedString(string: text, attributes: [.font: NSFont(name: "Helvetica", size: 12)!])
    let rtf = s.rtf(from: NSRange(location: 0, length: s.length))!
    let window = StickyWindowState(frame: "{{0, 0}, {200, 200}}", colorRGBA: [1, 1, 0.6, 1], floating: false, translucent: false, collapsed: false, order: order)
    return StickySnapshot(uuid: uuid, text: s, rtfData: rtf, window: window, modified: Date())
}

struct Account {
    let ak = V1.randomBytes(32)
    let userId = Base64URL.encode(V1.randomBytes(16))

    func engine(_ paths: Paths = tempPaths(), device: String = "mac-device-id-000000000") throws -> SyncEngine {
        try SyncEngine(paths: paths, userId: userId, deviceId: device, epoch: 1, accountKey: ak)
    }
}

/// A fake server log: assigns sequence numbers to pushed blobs, like the real one.
actor FakeLog {
    var blobs: [ServerBlob] = []

    /// Moves everything in the engine's outbox into the log and acks it.
    func drain(_ engine: SyncEngine, device: String = "mac") async throws -> [ServerBlob] {
        var added: [ServerBlob] = []
        for item in await engine.pending {
            if let covers = item.coversSeq { blobs.removeAll { $0.docId == item.docId && $0.seq <= covers } }
            let b = ServerBlob(seq: (blobs.map(\.seq).max() ?? 0) + 1, docId: item.docId, kind: item.kind, epoch: item.epoch, deviceId: device, ciphertext: item.ciphertext)
            blobs.append(b)
            added.append(b)
            try await engine.acked(clientId: item.clientId, seq: b.seq)
        }
        return added
    }

    func after(_ seq: Int) -> [ServerBlob] { blobs.filter { $0.seq > seq } }
}

// MARK: - Tests

@Suite struct SyncEngineTests {
    let account = Account()

    @Test func newNotesBecomeEncryptedBlobsThatAnotherDeviceCanRead() async throws {
        let mac = try account.engine()
        try await mac.createIndex(deviceName: "Test Mac", agreementPub: "pub")
        let summary = try await mac.ingest([snapshot("A", "Buy milk"), snapshot("B", "Call mom")])
        #expect(summary.created == 2)
        #expect(try await mac.queueOutgoing() == 3) // two notes + the index

        let log = FakeLog()
        let blobs = try await log.drain(mac)
        for b in blobs {
            let raw = try Base64URL.decode(b.ciphertext)
            #expect(raw.range(of: Data("Buy milk".utf8)) == nil) // ciphertext only
        }

        // Another device with the same account key rebuilds everything from the log.
        let other = try account.engine(device: "other-device-id-0000000")
        for b in await log.after(0) { #expect(try await other.apply(b) == .applied) }
        let entries = try await other.indexEntries()
        #expect(Set(entries.keys) == ["A", "B"])
        let doc = try await other.doc(entries["A"]!.docId)!
        #expect(try NoteDoc.content(doc).text == "Buy milk")
    }

    @Test func onlyChangedNotesAreSentAgain() async throws {
        let mac = try account.engine()
        try await mac.createIndex(deviceName: "Mac", agreementPub: "pub")
        _ = try await mac.ingest([snapshot("A", "one"), snapshot("B", "two")])
        try await mac.queueOutgoing()
        _ = try await FakeLog().drain(mac)

        let s = try await mac.ingest([snapshot("A", "one!"), snapshot("B", "two")])
        #expect(s.updated == 1 && s.unchanged == 1)
        #expect(try await mac.queueOutgoing() == 1)
        #expect(try await mac.queueOutgoing() == 0)
    }

    @Test func remoteChangesAreMergedNotEchoedAndSurviveAStaleFile() async throws {
        let mac = try account.engine()
        try await mac.createIndex(deviceName: "Mac", agreementPub: "pub")
        _ = try await mac.ingest([snapshot("A", "Buy milk\nCall mom")])
        try await mac.queueOutgoing()
        let log = FakeLog()
        _ = try await log.drain(mac)

        // The phone edits the note and pushes a change.
        let phone = try account.engine(device: "phone-device-id-0000000")
        for b in await log.after(0) { try await phone.apply(b) }
        let docId = try await phone.indexEntries()["A"]!.docId
        let phoneDoc = try await phone.doc(docId)!
        let before = phoneDoc.heads()
        try lineAwareUpdate(phoneDoc, NoteDoc.textObj(phoneDoc), to: "Buy milk\nBuy eggs\nCall mom")
        let change = try phoneDoc.encodeChangesSince(heads: before)
        let ctx = V1.BlobContext(ak: account.ak, userId: account.userId, docId: docId, epoch: 1, kind: .changes)
        let remote = ServerBlob(seq: 100, docId: docId, kind: .changes, epoch: 1, deviceId: "phone", ciphertext: Base64URL.encode(try V1.encryptBlob(ctx, change)))

        try await mac.apply(remote)
        #expect(try await mac.queueOutgoing() == 0) // the phone's change isn't sent back

        // Stickies still shows the old text plus a Mac edit (not written back yet).
        _ = try await mac.ingest([snapshot("A", "Buy milk\nCall mom!")])
        #expect(try await mac.noteText(uuid: "A") == "Buy milk\nBuy eggs\nCall mom!")
        #expect(await mac.cursor == 100)
    }

    @Test func smallDeletionsTombstoneButBulkDeletionsWait() async throws {
        let mac = try account.engine()
        try await mac.createIndex(deviceName: "Mac", agreementPub: "pub")
        let notes = (0..<8).map { snapshot("N\($0)", "note \($0)") }
        _ = try await mac.ingest(notes)

        let one = try await mac.ingest(Array(notes.dropFirst()))
        #expect(one.deleted == 1)
        #expect(try await mac.indexEntries()["N0"]?.deletedAt != nil)

        let bulk = try await mac.ingest(Array(notes.prefix(1)))   // 7 notes vanish at once
        #expect(bulk.guardedDeletions.count == 7 && bulk.deleted == 0)
        #expect(try await mac.indexEntries()["N1"]?.deletedAt == nil)
        try await mac.confirmPendingDeletion(present: ["N0"])
        #expect(try await mac.indexEntries()["N1"]?.deletedAt != nil)
    }

    @Test func confirmingAStaleBulkDeletionSparesNotesThatCameBack() async throws {
        let mac = try account.engine()
        try await mac.createIndex(deviceName: "Mac", agreementPub: "pub")
        let notes = (0..<8).map { snapshot("N\($0)", "note \($0)") }
        _ = try await mac.ingest(notes)
        _ = try await mac.ingest(Array(notes.prefix(1)))           // 7 vanish: held for confirmation
        let back = try await mac.ingest(Array(notes.dropLast()))  // 6 came back, N7 is gone
        #expect(back.deleted == 1)
        #expect(await mac.status.pendingDeletion == 0)

        _ = try await mac.ingest(Array(notes.prefix(1)))           // held again
        try await mac.confirmPendingDeletion(present: ["N0", "N1", "N2"]) // N1, N2 back since
        let entries = try await mac.indexEntries()
        #expect(entries["N1"]?.deletedAt == nil && entries["N2"]?.deletedAt == nil)
        #expect(entries["N3"]?.deletedAt != nil)
    }

    @Test func liveBlobsNeverMoveTheCursorPastAGap() async throws {
        let mac = try account.engine()
        try await mac.createIndex(deviceName: "Mac", agreementPub: "pub")
        _ = try await mac.ingest([snapshot("A", "a")])
        try await mac.queueOutgoing()
        let log = FakeLog()
        let blobs = try await log.drain(mac) // seqs 1, 2

        let other = try account.engine(device: "other-device-id-0000000")
        try await other.apply(blobs[1], live: true) // seq 2 before seq 1: applied, cursor stays
        #expect(await other.cursor == 0)
        try await other.apply(blobs[0], live: true)
        #expect(await other.cursor == 1)
        try await other.apply(blobs[1], live: false) // pulled pages always move it
        #expect(await other.cursor == 2)
        await other.caughtUp(seq: 7)
        #expect(await other.cursor == 7)
    }

    @Test func unreadableNotesAreNotTreatedAsDeleted() async throws {
        let mac = try account.engine()
        try await mac.createIndex(deviceName: "Mac", agreementPub: "pub")
        _ = try await mac.ingest([snapshot("A", "a"), snapshot("B", "b"), snapshot("C", "c")])
        let s = try await mac.ingest([snapshot("A", "a"), snapshot("C", "c")], unreadable: ["B"])
        #expect(s.deleted == 0)
    }

    @Test func aNewServerLogReuploadsEverythingAsSnapshots() async throws {
        let mac = try account.engine()
        try await mac.createIndex(deviceName: "Mac", agreementPub: "pub")
        _ = try await mac.ingest([snapshot("A", "a"), snapshot("B", "b")])
        try await mac.hello(logId: "log-1", headSeq: 0)
        try await mac.queueOutgoing()
        _ = try await FakeLog().drain(mac)

        try await mac.hello(logId: "log-2", headSeq: 0) // server restored from a backup
        let pending = await mac.pending
        #expect(pending.count == 3 && pending.allSatisfy { $0.kind == .snapshot && $0.coversSeq == nil })
        #expect(await mac.cursor == 0)
    }

    @Test func ownAcksMoveTheCursorAndCountForRollbackDetection() async throws {
        let mac = try account.engine()
        try await mac.createIndex(deviceName: "Mac", agreementPub: "pub")
        _ = try await mac.ingest([snapshot("A", "a")])
        try await mac.hello(logId: "log-1", headSeq: 0)
        try await mac.queueOutgoing()
        _ = try await FakeLog().drain(mac) // acked as seqs 1 and 2
        #expect(await mac.cursor == 2)
        // Pushes acked beyond what was pulled still count: a log rolled back below them is a restore.
        await mac.caughtUp(seq: 2)
        _ = try await mac.ingest([snapshot("A", "a b")])
        try await mac.queueOutgoing()
        for item in await mac.pending { try await mac.acked(clientId: item.clientId, seq: 9) } // a gap: cursor stays
        #expect(await mac.cursor == 2)
        try await mac.hello(logId: "log-1", headSeq: 5)
        #expect(await mac.cursor == 0)
        #expect(await !mac.pending.isEmpty)
    }

    @Test func aLogThatEndsBeforeTheCursorCountsAsRestored() async throws {
        let mac = try account.engine()
        try await mac.createIndex(deviceName: "Mac", agreementPub: "pub")
        _ = try await mac.ingest([snapshot("A", "a")])
        try await mac.hello(logId: "log-1", headSeq: 0)
        await mac.caughtUp(seq: 40)
        try await mac.hello(logId: "log-1", headSeq: 40) // same log, still there: nothing to redo
        #expect(await mac.pending.isEmpty)
        try await mac.hello(logId: "log-1", headSeq: 12) // rolled back without mark-restored
        #expect(await mac.cursor == 0)
        #expect(await !mac.pending.isEmpty)
    }

    @Test func compactsAfterManyChanges() async throws {
        let mac = try account.engine()
        try await mac.createIndex(deviceName: "Mac", agreementPub: "pub")
        let log = FakeLog()
        for i in 0...SyncEngine.compactAfterBlobs + 1 {
            _ = try await mac.ingest([snapshot("A", "edit \(i)")])
            try await mac.queueOutgoing()
            _ = try await log.drain(mac)
        }
        let blobs = await log.after(0)
        let noteBlobs = blobs.filter { $0.kind == .snapshot }
        #expect(noteBlobs.count == 1)
        #expect(blobs.count < 10) // the log was compacted down to a snapshot and a few changes

        let other = try account.engine(device: "other-device-id-0000000")
        for b in blobs { try await other.apply(b) }
        let docId = try await other.indexEntries()["A"]!.docId
        #expect(try NoteDoc.content(try await other.doc(docId)!).text == "edit \(SyncEngine.compactAfterBlobs + 1)")
    }

    @Test func stateSurvivesARestart() async throws {
        let paths = tempPaths()
        let mac = try account.engine(paths)
        try await mac.createIndex(deviceName: "Mac", agreementPub: "pub")
        _ = try await mac.ingest([snapshot("A", "kept")])
        try await mac.queueOutgoing()
        try await mac.save()

        let again = try account.engine(paths)
        #expect(try await again.noteText(uuid: "A") == "kept")
        #expect(await again.pending.count == 2) // the unsent outbox is kept
        #expect(try await again.ingest([snapshot("A", "kept")]).unchanged == 1)
    }
}
