import AppKit
import Darwin
import Foundation

/// The Stickies app itself: whether it's running, and quitting and relaunching it for the
/// closed-Stickies cycle (plan §4.4 B, ADR 0002 finding 10).
public protocol StickiesApp: Sendable {
    var isRunning: Bool { get }
    /// Asks Stickies to quit; true once it has exited, within `timeout`.
    func quit(timeout: TimeInterval) async -> Bool
    /// Starts Stickies without bringing it to the front.
    func launchInBackground() async
    /// Whether its windows show this directory's notes, so they can be edited through
    /// Accessibility. Only the real app; never a simulated one.
    var isReal: Bool { get }
}

/// The app for a Stickies directory: the real one for the real directory, and a simulated one
/// for any other (tests and development), so those never touch the real Stickies.
public func stickiesApp(for directory: URL) -> StickiesApp {
    let real = StickiesReader.realDirectory.standardizedFileURL.resolvingSymlinksInPath().path
    return directory.standardizedFileURL.resolvingSymlinksInPath().path == real
        ? RealStickies() : SimulatedStickies(directory: directory)
}

public struct RealStickies: StickiesApp {
    public static let bundleURL = URL(fileURLWithPath: "/System/Applications/Stickies.app")
    public init() {}

    /// From the process table, not `NSRunningApplication`, which only updates on the main run
    /// loop (ADR 0002, finding 10): this check guards every file write.
    public var pid: pid_t? {
        let count = proc_listallpids(nil, 0)
        guard count > 0 else { return nil }
        var pids = [pid_t](repeating: 0, count: Int(count) + 32)
        let n = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size))
        var path = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
        for pid in pids.prefix(Int(max(0, n))) where pid > 0 {
            guard proc_pidpath(pid, &path, UInt32(path.count)) > 0 else { continue }
            if String(cString: path).hasSuffix("/Stickies.app/Contents/MacOS/Stickies") { return pid }
        }
        return nil
    }

    public var isRunning: Bool { pid != nil }
    public var isReal: Bool { true }

    public func quit(timeout: TimeInterval) async -> Bool {
        guard let pid else { return true }
        _ = await MainActor.run { NSRunningApplication(processIdentifier: pid)?.terminate() }
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if kill(pid, 0) != 0 { return true }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
        return kill(pid, 0) != 0
    }

    public func launchInBackground() async {
        let config = NSWorkspace.OpenConfiguration()
        config.activates = false
        config.addsToRecentItems = false
        _ = try? await NSWorkspace.shared.openApplication(at: Self.bundleURL, configuration: config)
    }
}

/// Stands in for Stickies on a test directory: "running" while a marker file exists in it.
public struct SimulatedStickies: StickiesApp {
    public let directory: URL
    public init(directory: URL) { self.directory = directory }

    public var marker: URL { directory.appendingPathComponent(".stickeez-simulated-running") }
    public var isRunning: Bool { FileManager.default.fileExists(atPath: marker.path) }
    public var isReal: Bool { false }

    public func quit(timeout: TimeInterval) async -> Bool {
        try? FileManager.default.removeItem(at: marker)
        return true
    }

    public func launchInBackground() async {
        FileManager.default.createFile(atPath: marker.path, contents: Data())
    }
}

public enum WriteError: Error, Equatable {
    /// Hard rule (ADR 0002, decision 1): Stickies files are never written while it runs.
    case stickiesRunning
    /// The note holds images or other attachments, which Stickeez doesn't model; it's left alone.
    case hasAttachments
    case missing
}

/// Writes notes into the Stickies directory while Stickies isn't running (plan §4.4 B).
public struct StickiesFileWriter: Sendable {
    public let directory: URL
    public let app: StickiesApp

    public init(directory: URL, app: StickiesApp) {
        self.directory = directory
        self.app = app
    }

    /// The note's text with the document attributes Stickies saved, to write back unchanged.
    public func read(uuid: String) throws -> (text: NSAttributedString, documentAttributes: [NSAttributedString.DocumentAttributeKey: Any]) {
        let rtfd = directory.appendingPathComponent("\(uuid).rtfd")
        guard FileManager.default.fileExists(atPath: rtfd.path) else { throw WriteError.missing }
        var attrs: NSDictionary?
        let text = try NSAttributedString(url: rtfd, options: [.documentType: NSAttributedString.DocumentType.rtfd], documentAttributes: &attrs)
        var out: [NSAttributedString.DocumentAttributeKey: Any] = [:]
        for (k, v) in attrs ?? [:] { if let k = k as? String { out[NSAttributedString.DocumentAttributeKey(rawValue: k)] = v } }
        return (text, out)
    }

    /// Replaces note `uuid` with `text`, atomically. Refuses if Stickies is running, checked
    /// immediately before the file is swapped in.
    /// Whether note `uuid` holds images or other attachments: it can't be written, ever.
    public func hasAttachments(uuid: String) -> Bool {
        (try? hasAttachments(directory.appendingPathComponent("\(uuid).rtfd"))) ?? false
    }

    private func hasAttachments(_ rtfd: URL) throws -> Bool {
        try FileManager.default.contentsOfDirectory(atPath: rtfd.path).contains { $0 != "TXT.rtf" }
    }

    public func write(uuid: String, _ text: NSAttributedString, documentAttributes: [NSAttributedString.DocumentAttributeKey: Any] = [:]) throws {
        let fm = FileManager.default
        let dest = directory.appendingPathComponent("\(uuid).rtfd")
        guard fm.fileExists(atPath: dest.path) else { throw WriteError.missing }
        if try hasAttachments(dest) { throw WriteError.hasAttachments }
        guard !app.isRunning else { throw WriteError.stickiesRunning }

        var attrs = documentAttributes
        attrs[.documentType] = NSAttributedString.DocumentType.rtfd
        let wrapper = try text.fileWrapper(from: NSRange(location: 0, length: text.length), documentAttributes: attrs)
        // Not ending in .rtfd, so a scan never mistakes it for a note.
        let tmp = directory.appendingPathComponent(".\(uuid).rtfd.stickeez-\(UUID().uuidString.prefix(8))")
        try wrapper.write(to: tmp, options: [], originalContentsURL: nil)
        guard !app.isRunning else {
            try? fm.removeItem(at: tmp)
            throw WriteError.stickiesRunning
        }
        _ = try fm.replaceItemAt(dest, withItemAt: tmp)
    }
}
