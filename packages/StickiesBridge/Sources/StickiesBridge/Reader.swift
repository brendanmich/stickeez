import AppKit
import Foundation

/// Reads Stickies' files. Never writes (`StickiesFileWriter` does). Callers must run this off the main thread: until the app
/// has Full Disk Access, opening the container can block for minutes on a consent prompt (ADR 0001).
public struct StickiesReader: Sendable {
    public let directory: URL

    /// The real Stickies directory. `STICKEEZ_STICKIES_DIR` overrides it for tests and development.
    public static var defaultDirectory: URL {
        if let override = ProcessInfo.processInfo.environment["STICKEEZ_STICKIES_DIR"], !override.isEmpty {
            return URL(fileURLWithPath: override)
        }
        return realDirectory
    }

    /// Where Stickies keeps its notes.
    public static var realDirectory: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Containers/com.apple.Stickies/Data/Library/Stickies")
    }

    public init(directory: URL = StickiesReader.defaultDirectory) {
        self.directory = directory
    }

    public var stateURL: URL { directory.appendingPathComponent(".SavedStickiesState") }

    /// UUIDs of the notes on disk. The `.rtfd` folders are the source of truth for which notes
    /// exist (ADR 0002, finding 7).
    public func noteUUIDs() throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: directory.path)
            .filter { $0.hasSuffix(".rtfd") }
            .map { String($0.dropLast(5)) }
            .sorted()
    }

    public func windowStates() -> [String: StickyWindowState] {
        guard let data = try? Data(contentsOf: stateURL),
              let entries = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [[String: Any]]
        else { return [:] }
        var out: [String: StickyWindowState] = [:]
        for (order, e) in entries.enumerated() {
            guard let uuid = e["UUID"] as? String else { continue }
            let frame = e["Frame"] as? String ?? ""
            let color = e["StickyColor"] as? [String: Any]
            let rgba = ["Red", "Green", "Blue", "Alpha"].map { (color?[$0] as? NSNumber)?.doubleValue ?? 1 }
            var collapsed = false
            if let expanded = e["ExpandedSize"] as? String {
                collapsed = NSRectFromString(frame).height + 1 < NSSizeFromString(expanded).height
            }
            out[uuid] = StickyWindowState(
                frame: frame,
                colorRGBA: rgba,
                floating: e["Floating"] as? Bool ?? false,
                translucent: e["Translucent"] as? Bool ?? false,
                collapsed: collapsed,
                order: order
            )
        }
        return out
    }

    public func read(uuid: String, windows: [String: StickyWindowState]? = nil) throws -> StickySnapshot {
        let rtfd = directory.appendingPathComponent("\(uuid).rtfd")
        let rtfURL = rtfd.appendingPathComponent("TXT.rtf")
        let data = try Data(contentsOf: rtfURL)
        let text = try NSAttributedString(url: rtfd, options: [.documentType: NSAttributedString.DocumentType.rtfd], documentAttributes: nil)
        let modified = (try? FileManager.default.attributesOfItem(atPath: rtfURL.path)[.modificationDate] as? Date) ?? Date()
        return StickySnapshot(uuid: uuid, text: text, rtfData: data, window: (windows ?? windowStates())[uuid], modified: modified)
    }

    /// Every note on disk. Notes that fail to parse are reported, not skipped silently.
    public func scan() throws -> (notes: [StickySnapshot], failures: [String: Error]) {
        let windows = windowStates()
        var notes: [StickySnapshot] = []
        var failures: [String: Error] = [:]
        for uuid in try noteUUIDs() {
            do { notes.append(try read(uuid: uuid, windows: windows)) } catch { failures[uuid] = error }
        }
        return (notes, failures)
    }
}
