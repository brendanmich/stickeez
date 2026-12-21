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
        public var accessibility: Bool
        /// Full Disk Access is what reading the Stickies container needs (ADR 0002, decision 6).
        public var fix: String?

        public init(stickiesData: Access, accessibility: Bool, fix: String?) {
            self.stickiesData = stickiesData; self.accessibility = accessibility; self.fix = fix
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

    public static func check(directory: URL = StickiesReader.defaultDirectory) -> Report {
        let data = stickiesAccess(directory: directory)
        var fix: String?
        switch data {
        case .ok: fix = nil
        case .missing: fix = "Open Stickies once so it creates its folder."
        case .denied, .pending:
            fix = "Turn on Stickeez in System Settings → Privacy & Security → Full Disk Access. If it is already on, remove it with − and add it again (a rebuilt app needs a fresh entry)."
        }
        return Report(stickiesData: data, accessibility: AXIsProcessTrusted(), fix: fix)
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
