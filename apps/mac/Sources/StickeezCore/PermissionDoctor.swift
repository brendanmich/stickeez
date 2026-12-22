import ApplicationServices
import Foundation
import StickiesBridge

/// Checks permissions by trying them, not by reading toggles (plan §4.2).
public enum PermissionDoctor {
    public enum Access: String, Codable, Sendable {
        case ok
        /// The read didn't finish in time: a consent prompt is probably pending (ADR 0001, finding 8).
        case pending
        case denied
        case missing
    }

    public struct Report: Codable, Equatable, Sendable {
        public var stickiesData: Access
        /// Full Disk Access itself. Reading Stickies' folder also works with only the weaker "access
        /// data from other apps" consent, but that one is lost whenever the app is rebuilt, so setup
        /// asks for Full Disk Access (ADR 0002, decision 6).
        public var fullDiskAccess: Bool
        public var accessibility: Bool
        /// Full Disk Access is what reading the Stickies container needs (ADR 0002, decision 6).
        public var fix: String?

        public init(stickiesData: Access, fullDiskAccess: Bool, accessibility: Bool, fix: String?) {
            self.stickiesData = stickiesData; self.fullDiskAccess = fullDiskAccess
            self.accessibility = accessibility; self.fix = fix
        }
    }

    /// Reads the Stickies directory on a background thread, giving up after `timeout`.
    public static func stickiesAccess(directory: URL = StickiesReader.defaultDirectory, timeout: TimeInterval = 3) -> Access {
        let box = ResultBox()
        DispatchQueue.global().async {
            let result: Access
            do {
                _ = try FileManager.default.contentsOfDirectory(atPath: directory.path)
                result = .ok
            } catch let error as NSError where error.code == NSFileReadNoSuchFileError || error.code == NSFileNoSuchFileError {
                result = .missing
            } catch {
                result = .denied
            }
            box.set(result)
        }
        return box.wait(timeout) ?? .pending
    }

    /// The system TCC database can be opened only with Full Disk Access; opening it (without reading
    /// anything) is the usual probe and never shows a prompt.
    public static func hasFullDiskAccess() -> Bool {
        let fd = open("/Library/Application Support/com.apple.TCC/TCC.db", O_RDONLY)
        if fd >= 0 { close(fd) }
        return fd >= 0
    }

    public static func check(directory: URL = StickiesReader.defaultDirectory) -> Report {
        let data = stickiesAccess(directory: directory)
        let fda = hasFullDiskAccess()
        var fix: String?
        switch data {
        case .ok where !fda:
            fix = "Turn on Stickeez in System Settings → Privacy & Security → Full Disk Access. Stickeez can read Stickies for now, but without it that stops after the next update."
        case .ok: fix = nil
        case .missing: fix = "Open Stickies once, so it creates its folder."
        case .denied, .pending:
            fix = "Turn on Stickeez in System Settings → Privacy & Security → Full Disk Access. If it's already on, remove it with − and add it again (a rebuilt app needs a fresh entry)."
        }
        return Report(stickiesData: data, fullDiskAccess: fda, accessibility: AXIsProcessTrusted(), fix: fix)
    }

    private final class ResultBox: @unchecked Sendable {
        private var value: Access?
        private let sem = DispatchSemaphore(value: 0)
        private let lock = NSLock()
        func set(_ v: Access) { lock.withLock { value = v }; sem.signal() }
        func wait(_ t: TimeInterval) -> Access? {
            _ = sem.wait(timeout: .now() + t)
            return lock.withLock { value }
        }
    }
}
