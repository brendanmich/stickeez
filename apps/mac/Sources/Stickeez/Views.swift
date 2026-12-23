import AppKit
import StickeezCore
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Menu bar

struct MenuContent: View {
    @ObservedObject var model: AppModel
    let showWindow: () -> Void
    let showPairing: () -> Void

    var body: some View {
        Text(statusLine)
        if let detail = model.status?.detail, model.status?.state != "live" { Text(detail) }
        if (model.status?.pendingBulkDeletion ?? 0) > 0 {
            Button("Confirm Deleting \(Words.count(model.status!.pendingBulkDeletion, "Note"))…") { model.confirmBulkDeletion() }
        }
        if model.config?.recoveryKeyUnsaved == true { Text("⚠︎ Recovery key not saved") }
        if model.status?.dryRun == true {
            Text("Dry run: nothing is written into Stickies")
            if let waiting = model.status?.waitingForStickies, waiting > 0 { Text("\(Words.count(waiting, "change")) not written") }
        } else if let waiting = model.status?.waitingForStickies, waiting > 0 {
            Text("\(Words.count(waiting, "change")) waiting for Stickies to close")
            ForEach(model.status?.waitingReasons ?? [], id: \.self) { Text(Words.waitReason($0)) }
            if model.status?.waitingReasons?.contains("accessibility") == true {
                Button("Turn On Accessibility…") { openAccessibility() }
            }
            Text("They're written after 5 minutes away from your Mac, or now:")
            Button("Apply Now") { model.applyWaitingNow() }
                .help("Quits Stickies, writes the changes, and opens Stickies again.")
        }
        Divider()
        if model.isSetUp {
            Button("Sync Now") { model.syncNow() }
            Menu("Pause Syncing") {
                Button("For 1 Hour") { model.pause(Date().addingTimeInterval(3600)) }
                Button("Until Tomorrow") { model.pause(Calendar.current.startOfDay(for: Date().addingTimeInterval(86_400))) }
                Button("Resume") { model.pause(nil) }
            }
        }
        if model.isSetUp { Button("Pair a Phone…") { showPairing() } }
        Button(model.isSetUp ? "Settings…" : "Set Up Stickeez…") { showWindow() }
        Divider()
        Button("Quit Stickeez") { model.quit() }
            .help("Changes made while Stickeez is quit sync the next time it starts.")
    }

    var statusLine: String {
        guard model.isSetUp else { return "Stickeez · not set up" }
        guard let s = model.status else { return "Stickeez · starting…" }
        let toSend = Words.count(s.outbox, "change") + " to send"
        switch s.state {
        case "live":
            if s.outbox > 0 { return "Syncing · \(toSend)" }
            return s.lastPushedAt.map { "Synced · \(Words.ago($0))" } ?? "Synced"
        case "offline": return s.outbox > 0 ? "Offline · \(toSend)" : "Offline"
        case "signedOut": return "Signed out · sign in again in Settings"
        default: return Words.status(s.state)
        }
    }
}

/// Shared wording (docs/STYLEGUIDE.md): the same status labels, counts and times as the phone app.
enum Words {
    /// Why an edit waits for Stickies to close (WriteBack.WaitReason).
    static func waitReason(_ reason: String) -> String {
        switch reason {
        case "formatting": return "Formatting can only be written while Stickies is closed."
        case "accessibility": return "To write text while Stickies is open, turn on Stickeez in System Settings → Privacy & Security → Accessibility."
        case "window": return "Stickeez couldn't find the note's window in Stickies."
        default: return reason
        }
    }

    static func status(_ state: String) -> String {
        switch state {
        case "live": "Synced"
        case "catchingUp": "Syncing…"
        case "connecting": "Connecting…"
        case "offline": "Offline"
        case "paused": "Paused"
        case "signedOut": "Signed out"
        case "needsPermissions": "Needs permission"
        default: state
        }
    }

    /// "1 note", "2 notes".
    static func count(_ n: Int, _ noun: String) -> String { "\(n) \(n == 1 ? noun : noun + "s")" }

    /// "just now", "5 min ago", "3 hr ago", "2 days ago".
    static func ago(_ date: Date, now: Date = Date()) -> String {
        let s = max(0, Int(now.timeIntervalSince(date)))
        if s < 60 { return "just now" }
        if s < 3600 { return "\(s / 60) min ago" }
        if s < 86_400 { return "\(s / 3600) hr ago" }
        return "\(count(s / 86_400, "day")) ago"
    }
}

// MARK: - Main window (onboarding, then settings)

struct MainWindow: View {
    @ObservedObject var model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            switch model.step {
            case .server: ServerStep(model: model)
            case .account: AccountStep(model: model)
            case let .recoveryKey(key): RecoveryKeyStep(model: model, key: key)
            case .unlock: UnlockStep(model: model)
            case .permissions: PermissionsStep(model: model)
            case .done: SettingsPane(model: model)
            }
            if let error = model.error {
                Text(error).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(24)
        .frame(width: MainWindow.size.width, alignment: .topLeading)
        .disabled(model.busy)
        .wrappedInScrollView()
    }

    /// The window has this fixed size and never follows the SwiftUI layout (see showMainWindow);
    /// taller steps scroll.
    static let size = CGSize(width: 480, height: 520)
}

private extension View {
    func wrappedInScrollView() -> some View {
        ScrollView(.vertical) { self }
            .frame(width: MainWindow.size.width, height: MainWindow.size.height)
    }
}

struct ServerStep: View {
    @ObservedObject var model: AppModel
    var body: some View {
        Text("Welcome to Stickeez").font(.title2.bold())
        Text("Stickeez syncs your Stickies notes to your phone through a server that you or your server admin run. Your notes are encrypted on your devices, so the server can't read them.")
        TextField("Server address, like notes.example.com", text: $model.serverURL)
            .textFieldStyle(.roundedBorder)
            .onSubmit { Task { await model.checkServer() } }
        HStack { Spacer(); Button("Continue") { Task { await model.checkServer() } }.keyboardShortcut(.defaultAction) }
    }
}

struct AccountStep: View {
    @ObservedObject var model: AppModel
    @State private var creating = true
    @State private var invite = ""
    @State private var username = ""
    @State private var password = ""
    @State private var confirm = ""

    var body: some View {
        Picker("", selection: $creating) {
            Text("Create an account").tag(true)
            Text("Sign in").tag(false)
        }
        .pickerStyle(.segmented)
        Form {
            if creating { TextField("Invite code", text: $invite) }
            TextField("Username", text: $username)
            SecureField("Password (at least 12 characters)", text: $password)
            if creating { SecureField("Repeat password", text: $confirm) }
        }
        HStack {
            Button("Back") { model.step = .server }
            Spacer()
            Button(creating ? "Create Account" : "Sign In") {
                if creating && password != confirm { model.error = "The passwords don't match."; return }
                Task {
                    if creating { await model.createAccount(invite: invite, username: username, password: password) }
                    else { await model.signIn(username: username, password: password) }
                }
            }
            .keyboardShortcut(.defaultAction)
        }
    }
}

struct RecoveryKeyStep: View {
    @ObservedObject var model: AppModel
    let key: String
    @State private var confirmSkip = false

    var body: some View {
        Text("Your recovery key").font(.title2.bold())
        Text("If you lose all your devices, this key is the only way to get your notes back. Save it in a password manager or print it. Stickeez doesn't keep a copy, and your server admin can't recover it.")
        Text(key)
            .font(.system(.title3, design: .monospaced))
            .textSelection(.enabled)
            .padding(12)
            .frame(maxWidth: .infinity)
            .background(RoundedRectangle(cornerRadius: 8).fill(Color.secondary.opacity(0.12)))
        HStack {
            Button("Copy") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(key, forType: .string)
            }
            Button("Save to File…") { save() }
            Spacer()
            Button("Skip for Now") { confirmSkip = true }
            Button("I've Saved It") { model.recoveryKeyHandled(saved: true) }.keyboardShortcut(.defaultAction)
        }
        .alert("Continue without saving the recovery key?", isPresented: $confirmSkip) {
            Button("Go Back", role: .cancel) {}
            Button("Skip") { model.recoveryKeyHandled(saved: false) }
        } message: {
            Text("If you lose all your devices and this key, no one can recover your notes, not even your server admin.")
        }
    }

    func save() {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = "Stickeez recovery key.txt"
        panel.allowedContentTypes = [.plainText]
        guard panel.runModal() == .OK, let url = panel.url else { return }
        try? "Stickeez recovery key for \(model.config?.username ?? "") on \(model.config?.serverURL.absoluteString ?? "")\n\n\(key)\n"
            .write(to: url, atomically: true, encoding: .utf8)
    }
}

struct UnlockStep: View {
    @ObservedObject var model: AppModel
    @State private var key = ""
    var body: some View {
        Text("Unlock your notes").font(.title2.bold())
        Text("This account already has notes. Enter its recovery key to unlock them on this Mac.")
        TextField("XXXX-XXXX-…", text: $key).font(.system(.body, design: .monospaced)).textFieldStyle(.roundedBorder)
        HStack { Spacer(); Button("Unlock") { Task { await model.unlock(recoveryKey: key) } }.keyboardShortcut(.defaultAction) }
    }
}

struct PermissionsStep: View {
    @ObservedObject var model: AppModel
    @State private var report = PermissionDoctor.Report(stickiesData: .pending, fullDiskAccess: false, accessibility: false, fix: nil)

    var body: some View {
        Text("Allow access to Stickies").font(.title2.bold())
        Text("Stickeez reads your notes from Stickies' folder. macOS asks you to allow this once: in System Settings → Privacy & Security → Full Disk Access, turn on Stickeez.")
        Label(allowed ? "Full Disk Access is on" : "Full Disk Access isn't on yet",
              systemImage: allowed ? "checkmark.circle.fill" : "exclamationmark.triangle")
        Text("Optional: also turn on Stickeez in **Accessibility**. Then edits from your phone appear in notes while Stickies is open. Without it, they wait until Stickies is closed.")
            .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        Label(report.accessibility ? "Accessibility is on" : "Accessibility isn't on",
              systemImage: report.accessibility ? "checkmark.circle.fill" : "circle")
        HStack {
            Button("Open System Settings") {
                NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")!)
            }
            Button("Accessibility…") { openAccessibility() }
            Button("Check Again") { refresh() }
            Spacer()
            Button("Finish") { Task { await model.finishSetup() } }
                .keyboardShortcut(.defaultAction)
                .disabled(!allowed)
        }
        .onAppear { refresh() }
    }

    /// Not just "Stickies is readable": the "access data from other apps" prompt also allows that,
    /// but only until the next rebuild.
    var allowed: Bool { report.stickiesData == .ok && report.fullDiskAccess }

    func refresh() {
        Task.detached {
            let r = PermissionDoctor.check()
            await MainActor.run { report = r }
        }
    }
}

/// Asks macOS to list Stickeez under Accessibility, then opens that pane.
func openAccessibility() {
    let prompt = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
    _ = AXIsProcessTrustedWithOptions([prompt: true] as CFDictionary)
    NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")!)
}

struct SettingsPane: View {
    @ObservedObject var model: AppModel
    var body: some View {
        Text("Stickeez").font(.title2.bold())
        if let c = model.config {
            LabeledContent("Account", value: c.username)
            LabeledContent("Server", value: c.serverURL.absoluteString)
            LabeledContent("This Mac", value: c.deviceId)
        }
        if let s = model.status {
            LabeledContent("Status", value: Words.status(s.state))
            LabeledContent("Notes", value: "\(s.notes)")
        }
        LabeledContent("Login item", value: LoginItem.describe(LoginItem.status))
        HStack {
            LabeledContent("Accessibility", value: model.status?.permissions?.accessibility == true ? "On" : "Off")
            if model.status?.permissions?.accessibility != true {
                Button("Turn On…") { openAccessibility() }
            }
        }
        if model.status?.permissions?.accessibility != true {
            Text("With Accessibility on, edits from your phone appear in notes while Stickies is open.")
                .font(.callout).foregroundStyle(.secondary)
        }
        if model.config?.recoveryKeyUnsaved == true {
            Text("You haven't saved your recovery key. Without it, losing all your devices means losing your notes.").foregroundStyle(.orange)
        }
    }
}
