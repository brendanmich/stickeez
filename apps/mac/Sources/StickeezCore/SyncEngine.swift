// The agent's sync logic, with no networking: Stickies snapshots in, encrypted blobs out, server
// blobs in (plan §4.3, §7.3). SyncClient drives it over the socket; tests drive it directly.
import Automerge
import Foundation
import StickeezCrypto
import StickiesBridge

public struct OutboxItem: Codable, Equatable, Sendable {
    public var clientId: String
    public var docId: String
    public var kind: BlobKind
    public var epoch: UInt32
    public var coversSeq: Int?
    /// base64url of the encrypted blob.
    public var ciphertext: String
}

/// A blob as received from the server (`blobs` message).
public struct ServerBlob: Codable, Equatable, Sendable {
    public var seq: Int
    public var docId: String
    public var kind: BlobKind
    public var epoch: UInt32
    public var deviceId: String
    public var ciphertext: String
}

struct NoteRecord: Codable, Equatable {
    var docId: String
    /// Heads at which the doc and the Stickies file last agreed (raw, see `Set<ChangeHash>.raw()`).
    var bridgeHeads: Data
    var snapshotHash: String
    var deletedAt: Date?
    /// What the Stickies file holds at `bridgeHeads` (plan §4.3). Optional so older state files load.
    var fileBase: FileBase?
    /// The note's window frame from `.SavedStickiesState`, to find its window for Accessibility edits.
    var window: String?
    /// The doc has formatting the file doesn't, though they agree at `bridgeHeads`: a text-only
    /// Accessibility write couldn't carry it. It waits for Stickies to close.
    var formattingPending: Bool?
    /// An Accessibility write Stickies hasn't saved yet, with what to go back to if it never does.
    var unconfirmed: Unconfirmed?

    struct Unconfirmed: Codable, Equatable {
        var bridgeHeads: Data
        var fileBase: FileBase?
        var formattingPending: Bool?
        var at: Date
    }
}

/// A note whose doc has moved past what its Stickies file holds (plan §4.4): edits from another
/// device to write into Stickies.
public struct WritePlan: Sendable {
    public var uuid: String
    public var docId: String
    /// The doc's heads; once written, the file and the doc agree at these.
    public var heads: Data
    public var target: NoteContent
    /// What the file should hold now; the writer checks the file still does.
    public var base: FileBase
    public var snapshotHash: String
    public var window: String?
    /// The text differs (it can go in through Accessibility while Stickies runs). Otherwise only
    /// the formatting does, which needs Stickies closed.
    public var textChanged: Bool
}

struct DocSync: Codable, Equatable {
    /// Heads of everything the server has (ours acked or queued, and everything pulled).
    var serverHeads = Data()
    /// Highest log sequence number seen for this doc.
    var lastSeq = 0
    var blobsSinceSnapshot = 0
    var bytesSinceSnapshot = 0
}

struct EngineState: Codable {
    var notes: [String: NoteRecord] = [:]
    var docs: [String: DocSync] = [:]
    var logId: String?
    var cursor = 0
    /// The highest sequence number the server has confirmed (pulled, or acked for our own pushes).
    /// Optional so older state files still load.
    var highestSeq: Int?
    var lastPushedAt: Date?
    var lastPulledAt: Date?
    var pendingDeletion: [String] = []
}

public struct IngestSummary: Equatable, Sendable {
    public var created = 0, updated = 0, deleted = 0, unchanged = 0
    /// Notes that vanished in bulk; kept until the user confirms (plan §4.5).
    public var guardedDeletions: [String] = []
    public var unreadable: [String] = []
}

public actor SyncEngine {
    public static let compactAfterBlobs = 200
    public static let compactAfterBytes = 512 * 1024

    let paths: Paths
    let userId: String
    let deviceId: String
    let epoch: UInt32
    let ak: Data
    public let indexDocId: String
    private var state = EngineState()
    private var outbox: [OutboxItem] = []
    private var docs: [String: Document] = [:]
    private var dirty = Set<String>()

    public init(paths: Paths, userId: String, deviceId: String, epoch: UInt32, accountKey: Data) throws {
        self.paths = paths
        self.userId = userId
        self.deviceId = deviceId
        self.epoch = epoch
        self.ak = accountKey
        self.indexDocId = V1.indexDocId(ak: accountKey, userId: userId)
        try paths.prepare()
        if let s = try readJSON(EngineState.self, from: paths.state) { state = s }
        outbox = try readJSON([OutboxItem].self, from: paths.outbox) ?? []
    }

    // MARK: Persistence

    private func docURL(_ docId: String) -> URL { paths.docs.appendingPathComponent("\(docId).automerge") }

    func doc(_ docId: String) throws -> Document? {
        if let d = docs[docId] { return d }
        guard FileManager.default.fileExists(atPath: docURL(docId).path) else { return nil }
        let d = try Document(Data(contentsOf: docURL(docId)))
        docs[docId] = d
        return d
    }

    private func put(_ docId: String, _ doc: Document) {
        docs[docId] = doc
        dirty.insert(docId)
    }

    /// Docs first, then state and outbox: after a crash, the state can only lag the docs, which
    /// at worst re-sends changes the server already has (harmless; Automerge dedups by hash).
    public func save() throws {
        for id in dirty {
            if let d = docs[id] {
                try d.save().write(to: docURL(id), options: .atomic)
                try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: docURL(id).path)
            }
        }
        dirty.removeAll()
        try writeJSON(state, to: paths.state)
        try writeJSON(outbox, to: paths.outbox)
    }

    // MARK: Index

    public var hasIndex: Bool { (try? doc(indexDocId)) != nil }

    /// Creates the index doc. Only during account initialization: anywhere else, the index must
    /// come from the server, or two independent copies would conflict.
    public func createIndex(deviceName: String, agreementPub: String) throws {
        guard try doc(indexDocId) == nil else { return }
        put(indexDocId, try IndexDoc.create(deviceId: deviceId, deviceName: deviceName, agreementPub: agreementPub))
    }

    // MARK: Stickies → docs

    /// Reconciles what Stickies has on disk with the docs (plan §4.3). Unreadable notes count as
    /// present, so a parse failure never looks like a deletion.
    public func ingest(_ snapshots: [StickySnapshot], unreadable: [String] = [], now: Date = Date()) throws -> IngestSummary {
        guard let index = try doc(indexDocId) else { throw StoreError.notInitialized }
        var summary = IngestSummary(unreadable: unreadable)
        let present = Set(snapshots.map(\.uuid)).union(unreadable)

        for snap in snapshots {
            let hash = snap.contentHash
            let meta = NoteDoc.Meta(snap.window)
            if var rec = state.notes[snap.uuid], let doc = try doc(rec.docId) {
                if rec.snapshotHash == hash && rec.deletedAt == nil { summary.unchanged += 1; continue }
                let content = NoteMapper.content(from: snap.text)
                // Stickies saved: an Accessibility write is in the file now, or was undone there.
                rec.unconfirmed = nil
                // The file already holds the doc's text: a write into Stickies reached it (its state
                // may not have been saved, if the agent stopped right after). Not a Mac edit.
                let docNow = doc.heads()
                if docNow != rec.bridgeHeads.heads(), rec.deletedAt == nil {
                    let docContent = try NoteDoc.content(doc)
                    if docContent.text.unicodeScalars.elementsEqual(content.text.unicodeScalars) {
                        rec.bridgeHeads = docNow.raw()
                        rec.fileBase = FileBase(content: content)
                        rec.formattingPending = !docContent.sameFormatting(as: content)
                    }
                }
                let heads = rec.bridgeHeads.heads() ?? []
                let newHeads = try Bridge.applyFromStickies(doc: doc, bridgeHeads: heads, base: rec.fileBase, content: content, meta: meta, deviceId: deviceId, now: now)
                if newHeads != heads { put(rec.docId, doc) }
                rec.bridgeHeads = newHeads.raw()
                rec.snapshotHash = hash
                rec.fileBase = FileBase(content: content)
                rec.window = snap.window?.frame
                if rec.deletedAt != nil {
                    rec.deletedAt = nil
                    try IndexDoc.upsert(index, noteId: snap.uuid, docId: rec.docId, order: snap.window?.order ?? 0, origin: "mac", boundToMac: deviceId)
                    put(indexDocId, index)
                }
                state.notes[snap.uuid] = rec
                summary.updated += newHeads != heads ? 1 : 0
                summary.unchanged += newHeads == heads ? 1 : 0
            } else {
                let docId = Base64URL.encode(V1.randomBytes(16))
                let content = NoteMapper.content(from: snap.text)
                let doc = try NoteDoc.create(content, meta: meta, deviceId: deviceId, now: now)
                put(docId, doc)
                try IndexDoc.upsert(index, noteId: snap.uuid, docId: docId, order: snap.window?.order ?? 0, origin: "mac", boundToMac: deviceId)
                put(indexDocId, index)
                state.notes[snap.uuid] = NoteRecord(docId: docId, bridgeHeads: doc.heads().raw(), snapshotHash: hash, deletedAt: nil,
                                                    fileBase: FileBase(content: content), window: snap.window?.frame)
                summary.created += 1
            }
        }

        let active = state.notes.filter { $0.value.deletedAt == nil }
        let gone = active.keys.filter { !present.contains($0) }.sorted()
        if !gone.isEmpty {
            // Bulk-delete guard (plan §4.5): more than half the notes, or more than 5, at once.
            if gone.count > 5 || gone.count * 2 > active.count {
                state.pendingDeletion = gone
                summary.guardedDeletions = gone
            } else {
                try tombstone(gone, index: index, now: now)
                summary.deleted = gone.count
                state.pendingDeletion = []
            }
        } else {
            state.pendingDeletion = []
        }
        return summary
    }

    /// The user confirmed a guarded bulk deletion. Only notes still missing from Stickies
    /// (`present` is what is on disk now) are deleted: some may have come back since the prompt.
    public func confirmPendingDeletion(present: Set<String>, now: Date = Date()) throws {
        guard let index = try doc(indexDocId) else { throw StoreError.notInitialized }
        let gone = state.pendingDeletion.filter { !present.contains($0) && state.notes[$0]?.deletedAt == nil }
        try tombstone(gone, index: index, now: now)
        state.pendingDeletion = []
    }

    private func tombstone(_ uuids: [String], index: Document, now: Date) throws {
        for uuid in uuids {
            try IndexDoc.tombstone(index, noteId: uuid, at: now)
            state.notes[uuid]?.deletedAt = now
        }
        put(indexDocId, index)
    }

    // MARK: Docs → Stickies

    /// An Accessibility write Stickies hasn't saved after this long never will be (it saves within
    /// a few seconds, ADR 0002 finding 2): it's planned again.
    static let unconfirmedTimeout: TimeInterval = 30

    /// Accessibility writes Stickies hasn't saved yet.
    public var unconfirmedWrites: Int { state.notes.values.filter { $0.unconfirmed != nil }.count }

    /// Notes whose doc has edits their Stickies file doesn't (plan §4.4), in no particular order.
    public func pendingWrites(now: Date = Date()) throws -> [WritePlan] {
        var out: [WritePlan] = []
        for (uuid, var rec) in state.notes where rec.deletedAt == nil {
            guard let doc = try doc(rec.docId) else { continue }
            if let u = rec.unconfirmed {
                // Typed in, but Stickies hasn't saved it: wait, or, long after, take it as never written.
                guard now.timeIntervalSince(u.at) > Self.unconfirmedTimeout else { continue }
                rec.bridgeHeads = u.bridgeHeads
                rec.fileBase = u.fileBase
                rec.formattingPending = u.formattingPending
                rec.unconfirmed = nil
                state.notes[uuid] = rec
            }
            let heads = doc.heads()
            if heads == rec.bridgeHeads.heads() && rec.fileBase != nil && rec.formattingPending != true { continue }
            let target = try NoteDoc.content(doc)
            let base = try rec.fileBase ?? FileBase(content: NoteDoc.content(doc.forkAt(heads: rec.bridgeHeads.heads() ?? [])))
            if target.sameContent(as: base.content) {
                if rec.formattingPending == true { state.notes[uuid]?.formattingPending = nil }
                continue
            }
            out.append(WritePlan(
                uuid: uuid, docId: rec.docId, heads: heads.raw(), target: target, base: base, snapshotHash: rec.snapshotHash,
                window: rec.window, textChanged: !target.text.unicodeScalars.elementsEqual(base.content.text.unicodeScalars)))
        }
        return out
    }

    /// `plan` was written into Stickies: the file now holds `base`, and the doc and the file agree
    /// at the plan's heads. `snapshotHash` is the file's new hash when it's already on disk (a
    /// direct write); after an Accessibility edit it comes with Stickies' next save instead.
    public func wrote(_ plan: WritePlan, base: FileBase, snapshotHash: String?) {
        guard var rec = state.notes[plan.uuid], rec.docId == plan.docId else { return }
        if let snapshotHash {
            rec.snapshotHash = snapshotHash
            rec.unconfirmed = nil
        } else {
            rec.unconfirmed = rec.unconfirmed ?? .init(bridgeHeads: rec.bridgeHeads, fileBase: rec.fileBase, formattingPending: rec.formattingPending, at: Date())
        }
        rec.bridgeHeads = plan.heads
        rec.fileBase = base
        // A file write carried all it could. Text typed in through Accessibility didn't carry its formatting.
        rec.formattingPending = snapshotHash == nil && !plan.target.sameFormatting(as: base.content) ? true : nil
        state.notes[plan.uuid] = rec
    }

    // MARK: Docs → outbox

    /// Encrypts every doc's changes the server doesn't have yet into the outbox. Returns how many
    /// blobs were queued.
    @discardableResult
    public func queueOutgoing() throws -> Int {
        var queued = 0
        var ids = Array(Set(state.notes.values.map(\.docId)))
        ids.append(indexDocId)
        for docId in ids {
            guard let doc = try doc(docId) else { continue }
            var sync = state.docs[docId] ?? DocSync()
            let known = sync.serverHeads.heads() ?? []
            guard doc.heads() != known else { continue }
            let changes = try doc.encodeChangesSince(heads: known)
            guard !changes.isEmpty else { continue }
            try enqueue(docId: docId, kind: .changes, plaintext: changes, coversSeq: nil)
            sync.serverHeads = doc.heads().raw()
            sync.blobsSinceSnapshot += 1
            sync.bytesSinceSnapshot += changes.count
            state.docs[docId] = sync
            queued += 1
        }
        return queued
    }

    private func enqueue(docId: String, kind: BlobKind, plaintext: Data, coversSeq: Int?) throws {
        let ctx = V1.BlobContext(ak: ak, userId: userId, docId: docId, epoch: epoch, kind: kind)
        let blob = try V1.encryptBlob(ctx, plaintext)
        outbox.append(OutboxItem(
            clientId: Base64URL.encode(V1.randomBytes(9)), docId: docId, kind: kind, epoch: epoch,
            coversSeq: coversSeq, ciphertext: Base64URL.encode(blob)))
    }

    public var pending: [OutboxItem] { outbox }

    /// The server stored a blob. Compacts the doc if its log grew past the thresholds (§7.3).
    public func acked(clientId: String, seq: Int, now: Date = Date()) throws {
        guard let i = outbox.firstIndex(where: { $0.clientId == clientId }) else { return }
        let item = outbox.remove(at: i)
        var sync = state.docs[item.docId] ?? DocSync()
        sync.lastSeq = max(sync.lastSeq, seq)
        state.docs[item.docId] = sync
        state.lastPushedAt = now
        state.highestSeq = max(state.highestSeq ?? 0, seq)
        // The server never echoes our own pushes, and it sends acks and broadcasts in order: if
        // this is the next number, everything before it has arrived.
        if seq == state.cursor + 1 { state.cursor = seq }
        try compactIfNeeded(item.docId)
    }

    private func compactIfNeeded(_ docId: String) throws {
        guard var sync = state.docs[docId], let doc = try doc(docId),
              sync.blobsSinceSnapshot > Self.compactAfterBlobs || sync.bytesSinceSnapshot > Self.compactAfterBytes,
              !outbox.contains(where: { $0.docId == docId }) else { return }
        // Everything up to lastSeq is covered by this snapshot, so the server can drop it.
        try enqueue(docId: docId, kind: .snapshot, plaintext: doc.save(), coversSeq: sync.lastSeq)
        sync.serverHeads = doc.heads().raw()
        sync.blobsSinceSnapshot = 0
        sync.bytesSinceSnapshot = 0
        state.docs[docId] = sync
    }

    // MARK: Server → docs

    /// The server's log identity. A different one means the server lost data or was restored from
    /// a backup: start over from 0 and re-upload everything as snapshots (§7.3 `hello`).
    /// A log that ends before our cursor was rolled back too (restored without `mark-restored`):
    /// treat it the same way, or this Mac would wait for sequence numbers already past.
    public func hello(logId: String, headSeq: Int) throws {
        if let known = state.logId, known != logId || headSeq < max(state.cursor, state.highestSeq ?? 0) {
            state.cursor = 0
            state.highestSeq = nil
            outbox.removeAll()
            for id in Array(state.docs.keys) { state.docs[id] = DocSync() }
            var ids = Set(state.notes.values.map(\.docId))
            ids.insert(indexDocId)
            for docId in ids {
                guard let doc = try doc(docId) else { continue }
                try enqueue(docId: docId, kind: .snapshot, plaintext: doc.save(), coversSeq: nil)
                var sync = DocSync()
                sync.serverHeads = doc.heads().raw()
                state.docs[docId] = sync
            }
        }
        state.logId = logId
    }

    public var cursor: Int { state.cursor }

    /// The server says everything up to `seq` has been sent (`caughtUp`).
    public func caughtUp(seq: Int) {
        state.cursor = max(state.cursor, seq)
    }

    public enum ApplyResult: Equatable, Sendable { case applied, skipped(String) }

    /// Decrypts and merges one blob from the log. Blobs that can't be opened are skipped (and
    /// reported), so one bad blob can't stall the log. A pulled page moves the cursor; a live blob
    /// (`live`) moves it only when it is the next one, so a gap is never jumped over and is
    /// pulled on the next connection instead. Applying a blob twice is harmless.
    @discardableResult
    public func apply(_ blob: ServerBlob, live: Bool = false, now: Date = Date()) throws -> ApplyResult {
        defer {
            if !live || blob.seq == state.cursor + 1 { state.cursor = max(state.cursor, blob.seq) }
            state.highestSeq = max(state.highestSeq ?? 0, blob.seq)
            state.lastPulledAt = now
        }
        guard blob.epoch == epoch else { return .skipped("epoch \(blob.epoch)") }
        let plaintext: Data
        do {
            let ctx = V1.BlobContext(ak: ak, userId: userId, docId: blob.docId, epoch: blob.epoch, kind: blob.kind)
            plaintext = try V1.decryptBlob(ctx, Base64URL.decode(blob.ciphertext))
        } catch {
            return .skipped("undecryptable")
        }
        var sync = state.docs[blob.docId] ?? DocSync()
        let existing = try doc(blob.docId)
        // `server` tracks exactly what the server has: its old heads plus this blob.
        let server = existing.map { try? $0.forkAt(heads: sync.serverHeads.heads() ?? []) } ?? nil
        let serverDoc = server ?? Document()
        let main = existing ?? Document()
        switch blob.kind {
        case .changes:
            try serverDoc.applyEncodedChanges(encoded: plaintext)
            try main.applyEncodedChanges(encoded: plaintext)
        case .snapshot:
            let snap = try Document(plaintext)
            try serverDoc.merge(other: snap)
            try main.merge(other: snap)
            sync.blobsSinceSnapshot = 0
            sync.bytesSinceSnapshot = 0
        }
        sync.serverHeads = serverDoc.heads().raw()
        sync.lastSeq = max(sync.lastSeq, blob.seq)
        state.docs[blob.docId] = sync
        put(blob.docId, main)
        return .applied
    }

    // MARK: Status

    public struct Snapshot: Codable, Equatable, Sendable {
        public var notes: Int
        public var deletedNotes: Int
        public var outbox: Int
        public var cursor: Int
        public var lastPushedAt: Date?
        public var lastPulledAt: Date?
        public var pendingDeletion: Int
    }

    public var status: Snapshot {
        Snapshot(
            notes: state.notes.values.filter { $0.deletedAt == nil }.count,
            deletedNotes: state.notes.values.filter { $0.deletedAt != nil }.count,
            outbox: outbox.count,
            cursor: state.cursor,
            lastPushedAt: state.lastPushedAt,
            lastPulledAt: state.lastPulledAt,
            pendingDeletion: state.pendingDeletion.count
        )
    }

    /// Plain text of a note, for tests and diagnostics (never logged).
    public func noteText(uuid: String) throws -> String? {
        guard let rec = state.notes[uuid], let doc = try doc(rec.docId) else { return nil }
        return try NoteDoc.content(doc).text
    }

    public func indexEntries() throws -> [String: IndexDoc.Entry] {
        guard let index = try doc(indexDocId) else { return [:] }
        return try IndexDoc.entries(index)
    }
}
