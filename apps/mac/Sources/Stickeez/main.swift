import AppKit
import StickeezCore
import SwiftUI

// One binary, two modes: `Stickeez <command>` runs a headless CLI command; no arguments runs the
// menu-bar app.
let args = Array(CommandLine.arguments.dropFirst()).filter { !$0.hasPrefix("-NS") && !$0.hasPrefix("-Apple") }
if let first = args.first, CLI.commands.contains(first) {
    let code = await CLI.run(args)
    exit(code)
}

// A second copy started by hand hands over to the one already running (usually the launcher's).
let showNotification = Notification.Name("org.stickeez.show")
// The launcher (`Stickeez launch`) is also this bundle, so only copies with a UI count.
if Launcher.runningApp() != nil {
    DistributedNotificationCenter.default().postNotificationName(showNotification, object: nil, deliverImmediately: true)
    exit(0)
}

StickeezApp.main()

struct StickeezApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    var body: some Scene {
        MenuBarExtra {
            MenuContent(model: delegate.model, showWindow: delegate.showMainWindow, showPairing: delegate.showPairWindow)
        } label: {
            MenuIcon(model: delegate.model)
        }
    }
}

struct MenuIcon: View {
    @ObservedObject var model: AppModel
    var body: some View {
        Image(systemName: model.status == nil || model.status?.state == "live" || model.status?.state == "paused" ? "note.text" : "exclamationmark.triangle")
    }
}

/// Starts the agent at launch (menu content is only built when the menu opens, so this can't
/// live in a view) and owns the setup / settings window.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    let model = AppModel()
    let pair = PairModel()
    private var window: NSWindow?
    private var pairWindow: NSWindow?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let center = DistributedNotificationCenter.default()
        center.addObserver(forName: CLI.quitNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.model.quit() }
        }
        center.addObserver(forName: CLI.scanNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.model.syncNow() }
        }
        center.addObserver(forName: showNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.showMainWindow() }
        }
        if model.isSetUp {
            Launcher.ensureWatched()
            Task { await model.startAgent() }
        } else {
            showMainWindow()
        }
    }

    func showMainWindow() {
        if window == nil {
            let hosting = NSHostingController(rootView: MainWindow(model: model))
            // Any automatic sizing (the default .minSize/.maxSize, or .preferredContentSize) ties the
            // window to the SwiftUI layout, and in release builds that loops inside one constraints
            // pass until AppKit aborts the app ("more Update Constraints in Window passes than there
            // are views"). The window gets a fixed size instead.
            hosting.sizingOptions = []
            let w = NSWindow(contentViewController: hosting)
            w.setContentSize(MainWindow.size)
            w.title = "Stickeez"
            w.styleMask = [.titled, .closable]
            w.isReleasedWhenClosed = false
            w.center()
            window = w
        }
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func showPairWindow() {
        if pairWindow == nil {
            let view = PairView(
                pair: pair, serverURL: Self.address(model.config?.serverURL),
                restart: { [weak self] in self?.pair.start(agent: self?.model.agent) },
                close: { [weak self] in self?.pairWindow?.close() })
            let hosting = NSHostingController(rootView: view)
            hosting.sizingOptions = [] // fixed size, as for the main window
            let w = NSWindow(contentViewController: hosting)
            w.setContentSize(PairView.size)
            w.title = "Pair a Phone"
            w.styleMask = [.titled, .closable]
            w.isReleasedWhenClosed = false
            w.delegate = self
            w.center()
            pairWindow = w
        }
        if pairWindow?.isVisible != true { pair.start(agent: model.agent) }
        pairWindow?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    /// The server's address as typed into Safari: host, and port if there is one.
    static func address(_ url: URL?) -> String {
        guard let url, let host = url.host else { return "your server" }
        return url.port.map { "\(host):\($0)" } ?? host
    }

    nonisolated func windowWillClose(_ notification: Notification) {
        Task { @MainActor in
            if (notification.object as? NSWindow) === pairWindow { pair.stop() }
        }
    }
}
