import Automerge
import Foundation

/// The per-user index document (plan §6.1): which notes exist and which devices are trusted.
/// Created once, by the Mac that initializes the account; every other device loads it.
public enum IndexDoc {
    public static let schemaVersion: Int64 = 1

    public struct Entry: Equatable, Sendable {
        public var docId: String
        public var order: Int
        public var origin: String
        public var boundToMac: String?
        public var deletedAt: Date?
    }

    public static func create(deviceId: String, deviceName: String, agreementPub: String, now: Date = Date()) throws -> Document {
        let doc = Document()
        try doc.put(obj: .ROOT, key: "schemaVersion", value: .Int(schemaVersion))
        _ = try doc.putObject(obj: .ROOT, key: "notes", ty: .Map)
        let devices = try doc.putObject(obj: .ROOT, key: "devices", ty: .Map)
        let d = try doc.putObject(obj: devices, key: deviceId, ty: .Map)
        try doc.put(obj: d, key: "name", value: .String(deviceName))
        try doc.put(obj: d, key: "kind", value: .String("mac"))
        try doc.put(obj: d, key: "agreementPub", value: .String(agreementPub))
        try doc.put(obj: d, key: "addedAt", value: .Timestamp(now))
        return doc
    }

    static func map(_ doc: Document, _ key: String) throws -> ObjId {
        guard case let .Object(id, .Map)? = try doc.get(obj: .ROOT, key: key) else {
            throw StoreError.corrupt("index doc has no \(key) map")
        }
        return id
    }

    public static func entries(_ doc: Document) throws -> [String: Entry] {
        let notes = try map(doc, "notes")
        var out: [String: Entry] = [:]
        for noteId in doc.keys(obj: notes) {
            guard case let .Object(e, .Map)? = try doc.get(obj: notes, key: noteId),
                  case let .Scalar(.String(docId))? = try doc.get(obj: e, key: "docId") else { continue }
            var entry = Entry(docId: docId, order: 0, origin: "mac", boundToMac: nil, deletedAt: nil)
            if case let .Scalar(.Int(o))? = try doc.get(obj: e, key: "order") { entry.order = Int(o) }
            if case let .Scalar(.String(o))? = try doc.get(obj: e, key: "origin") { entry.origin = o }
            if case let .Scalar(.String(b))? = try doc.get(obj: e, key: "boundToMac") { entry.boundToMac = b }
            if case let .Scalar(.Timestamp(t))? = try doc.get(obj: e, key: "deletedAt") { entry.deletedAt = t }
            out[noteId] = entry
        }
        return out
    }

    /// Adds or updates a note entry; only fields that differ are written.
    public static func upsert(_ doc: Document, noteId: String, docId: String, order: Int, origin: String, boundToMac: String?) throws {
        let notes = try map(doc, "notes")
        let e: ObjId
        if case let .Object(existing, .Map)? = try doc.get(obj: notes, key: noteId) {
            e = existing
        } else {
            e = try doc.putObject(obj: notes, key: noteId, ty: .Map)
        }
        func set(_ key: String, _ v: ScalarValue) throws {
            if case let .Scalar(cur)? = try doc.get(obj: e, key: key), cur == v { return }
            try doc.put(obj: e, key: key, value: v)
        }
        try set("docId", .String(docId))
        try set("order", .Int(Int64(order)))
        try set("origin", .String(origin))
        if let boundToMac { try set("boundToMac", .String(boundToMac)) }
        if case .Scalar? = try doc.get(obj: e, key: "deletedAt") { try doc.delete(obj: e, key: "deletedAt") }
    }

    /// Tombstones a note (plan §6.3: delete wins; content is kept for Recently Deleted).
    public static func tombstone(_ doc: Document, noteId: String, at: Date = Date()) throws {
        let notes = try map(doc, "notes")
        guard case let .Object(e, .Map)? = try doc.get(obj: notes, key: noteId) else { return }
        try doc.put(obj: e, key: "deletedAt", value: .Timestamp(at))
    }
}

public enum StoreError: Error, Equatable {
    case corrupt(String)
    case notInitialized
}
