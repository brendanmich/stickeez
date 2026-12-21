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

// A second copy started by hand hands over to the one already running (usually launchd's).
let showNotification = Notification.Name("org.stickeez.show")
let me = ProcessInfo.processInfo.processIdentifier
if let id = Bundle.main.bundleIdentifier,
   NSRunningApplication.runningApplications(withBundleIdentifier: id).contains(where: { $0.processIdentifier != me }) {
    DistributedNotificationCenter.default().postNotificationName(showNotification, object: nil, deliverImmediately: true)
    exit(0)
}

StickeezApp.main()

struct StickeezApp: App {
    @StateObject private var model = AppModel()
    @Environment(\.openWindow) private var openWindow

    var body: some Scene {
        MenuBarExtra {
            MenuContent(model: model)
                .task { await setUp() }
        } label: {
            Image(systemName: model.status?.state == "live" || model.status == nil ? "note.text" : "exclamationmark.triangle")
        }
        Window("stickeez", id: "main") {
            MainWindow(model: model)
        }
        .windowResizability(.contentSize)
    }

    @MainActor
    func setUp() async {
        DistributedNotificationCenter.default().addObserver(forName: showNotification, object: nil, queue: .main) { _ in
            Task { @MainActor in
                openWindow(id: "main")
                NSApp.activate(ignoringOtherApps: true)
            }
        }
        if model.isSetUp {
            await model.startAgent()
        } else {
            openWindow(id: "main")
            NSApp.activate(ignoringOtherApps: true)
        }
    }
}
