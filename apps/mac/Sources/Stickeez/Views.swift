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
            Button("Confirm deleting \(model.status!.pendingBulkDeletion) notes…") { model.confirmBulkDeletion() }
        }
        if model.config?.recoveryKeyUnsaved == true { Text("⚠︎ No recovery key saved") }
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
        switch s.state {
        case "live":
            let ago = s.lastPushedAt.map { relative($0) } ?? "nothing sent yet"
            return s.outbox > 0 ? "Syncing · \(s.outbox) queued" : "Synced · \(ago)"
        case "catchingUp": return "Catching up…"
        case "offline": return "Offline · \(s.outbox) changes queued"
        case "paused": return "Paused"
        case "signedOut": return "Signed out · sign in again in Settings"
        case "needsPermissions": return "Permissions need attention"
        default: return s.state
        }
    }

    func relative(_ d: Date) -> String {
        let s = Int(-d.timeIntervalSinceNow)
        return s < 60 ? "\(s) s ago" : s < 3600 ? "\(s / 60) min ago" : "\(s / 3600) h ago"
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
        Text("Stickeez syncs your Stickies to your phone through a server you or your admin run. Notes are encrypted on your devices; the server can't read them.")
        TextField("Server address, e.g. notes.example.com", text: $model.serverURL)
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
            SecureField("Password (12+ characters)", text: $password)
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
            Text("If you lose all your devices and this key, your notes cannot be recovered by anyone, including your server admin. You can make a new key later in Settings.")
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
        Text("Stickeez reads your notes from Stickies' folder. macOS needs you to allow this once in System Settings → Privacy & Security → Full Disk Access: turn on Stickeez.")
        Label(allowed ? "Full Disk Access: on" : "Full Disk Access: not on yet",
              systemImage: allowed ? "checkmark.circle.fill" : "exclamationmark.triangle")
        HStack {
            Button("Open System Settings") {
                NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")!)
            }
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
            LabeledContent("Status", value: s.state)
            LabeledContent("Notes", value: "\(s.notes)")
        }
        LabeledContent("Login item", value: LoginItem.describe(LoginItem.status))
        if model.config?.recoveryKeyUnsaved == true {
            Text("You haven't saved a recovery key. Without it, losing all your devices means losing your notes.").foregroundStyle(.orange)
        }
    }
}
