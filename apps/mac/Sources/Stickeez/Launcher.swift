import AppKit
import StickeezCore

/// What the LaunchAgent runs (`Stickeez launch`), instead of the app itself.
///
/// macOS doesn't apply the app's Full Disk Access to a copy that launchd starts directly: its reads
/// of Stickies' folder hang (found in the first real install). So launchd starts this small
/// launcher, which opens the app through LaunchServices, like a double-click, and waits for it.
/// The launcher never reads Stickies, so it needs no permissions itself.
///
/// The exit code keeps plan §4.1's behaviour: Quit writes `Paths.quitMarker` and the launcher exits
/// 0, so launchd leaves it alone until the next login; a crash leaves no marker, the launcher exits
/// 1, and launchd runs it again after ThrottleInterval, which reopens the app.
enum Launcher {
    static func run() async -> Int32 {
        let paths = Paths()
        try? FileManager.default.removeItem(at: paths.quitMarker)
        let pid: pid_t
        if let running = runningApp() {
            pid = running // opened by hand before launchd got to us; just watch it
        } else {
            let config = NSWorkspace.OpenConfiguration()
            config.activates = false
            // LaunchServices may count this process as an instance of the app (same bundle), and
            // would then return it instead of starting the real one.
            config.createsNewApplicationInstance = true
            do {
                pid = try await NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: config).processIdentifier
            } catch {
                FileHandle.standardError.write(Data("Couldn't open \(Bundle.main.bundleURL.path): \(error.localizedDescription)\n".utf8))
                return 1
            }
        }
        // kill(pid, 0), not NSRunningApplication.isTerminated, which needs a main run loop
        // (ADR 0002, finding 13).
        while kill(pid, 0) == 0 || errno == EPERM {
            try? await Task.sleep(nanoseconds: 1_000_000_000)
        }
        guard FileManager.default.fileExists(atPath: paths.quitMarker.path) else { return 1 }
        try? FileManager.default.removeItem(at: paths.quitMarker)
        return 0
    }

    /// The running menu-bar app, if any. CLI copies of this binary (including this launcher) have
    /// no UI, so they never count.
    static func runningApp() -> pid_t? {
        guard let id = Bundle.main.bundleIdentifier else { return nil }
        let me = ProcessInfo.processInfo.processIdentifier
        return NSRunningApplication.runningApplications(withBundleIdentifier: id)
            .first { $0.processIdentifier != me && $0.activationPolicy != .prohibited }?
            .processIdentifier
    }

    /// Makes sure the launcher is watching this app, so a crash is restarted even when the app was
    /// opened by hand (after Quit, or from Finder). launchctl without -k doesn't touch a running job.
    static func ensureWatched() {
        guard LoginItem.status == .enabled else { return }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        p.arguments = ["kickstart", "gui/\(getuid())/\(LoginItem.label)"]
        try? p.run()
    }
}
