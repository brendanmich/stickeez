import AppKit
import Foundation
import StickeezCore
import SwiftUI

@MainActor
final class AppModel: ObservableObject {
    enum Step: Equatable {
        case server, account, recoveryKey(String), unlock, permissions, done
    }

    let paths = Paths()
    lazy var secrets: SecretStore = SecretStoreFactory.make(paths)
    @Published var config: AgentConfig?
    @Published var status: AgentStatus?
    @Published var step: Step = .server
    @Published var serverURL = ""
    @Published var busy = false
    @Published var error: String?
    private(set) var agent: Agent?

    init() {
        config = try? AgentConfig.load(paths)
        if let config, let key = AccountSetup(paths: paths, secrets: secrets).unseenRecoveryKey(for: config),
           (try? secrets.get(.accountKey)) != nil {
            // Setup stopped before the recovery key was shown (quit, crash): show it now.
            serverURL = config.serverURL.absoluteString
            step = .recoveryKey(key)
        } else if let config, (try? secrets.get(.accountKey)) != nil {
            serverURL = config.serverURL.absoluteString
            step = .done
        } else if let config {
            serverURL = config.serverURL.absoluteString
            step = .unlock
        }
    }

    var isSetUp: Bool { step == .done && config != nil }

    // MARK: Running

    func startAgent() async {
        guard agent == nil, let config else { return }
        do {
            let agent = try Agent(paths: paths, config: config, secrets: secrets) { status in
                Task { @MainActor [weak self] in self?.status = status }
            }
            self.agent = agent
            await agent.start()
        } catch SecretError.unreadableFromThisBuild {
            error = "This build of Stickeez can't read the keychain items of the previous one. Update with scripts/mac/update.sh, or sign in again."
            step = .unlock
        } catch {
            self.error = "Couldn't start syncing. \(error)"
        }
    }

    func pause(_ until: Date?) {
        Task { await agent?.pause(until: until) }
    }

    func syncNow() {
        Task { await agent?.requestScan() }
    }

    func applyWaitingNow() {
        Task { await agent?.applyWaitingNow() }
    }

    func confirmBulkDeletion() {
        Task { try? await agent?.confirmBulkDeletion() }
    }

    func quit() {
        Task {
            await agent?.stop()
            // The launcher sees the marker, exits 0, and launchd leaves us quit until the next
            // login (plan §4.1). Without it, the launcher treats the exit as a crash.
            FileManager.default.createFile(atPath: paths.quitMarker.path, contents: nil)
            exit(0)
        }
    }

    // MARK: Onboarding

    func checkServer() async {
        error = nil
        var text = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.contains("://") { text = "https://\(text)" }
        guard let url = URL(string: text), let host = url.host, url.scheme == "https" || host == "localhost" || host == "127.0.0.1" else {
            error = "Enter your server's address. It starts with https://."
            return
        }
        busy = true
        defer { busy = false }
        do {
            let (_, response) = try await URLSession.shared.data(from: url.appendingPathComponent("healthz"))
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
            serverURL = url.absoluteString
            step = .account
        } catch {
            self.error = "Couldn't reach a Stickeez server at \(url.absoluteString). Check the address and your connection."
        }
    }

    func createAccount(invite: String, username: String, password: String) async {
        await runSetup { try await $0.create(server: $1, invite: invite, username: username, password: password) }
    }

    func signIn(username: String, password: String) async {
        await runSetup { try await $0.signIn(server: $1, username: username, password: password) }
    }

    private func runSetup(_ f: (AccountSetup, URL) async throws -> AccountSetup.Outcome) async {
        guard let url = URL(string: serverURL) else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            switch try await f(AccountSetup(paths: paths, secrets: secrets), url) {
            case let .created(config, recoveryKey):
                self.config = config
                step = .recoveryKey(recoveryKey)
            case let .needsUnlock(config):
                self.config = config
                step = .unlock
            }
        } catch let e as APIError {
            error = e.message
        } catch {
            self.error = "\(error)"
        }
    }

    func unlock(recoveryKey: String) async {
        guard let config else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            self.config = try await AccountSetup(paths: paths, secrets: secrets).unlock(config: config, recoveryKey: recoveryKey)
            step = .permissions
        } catch {
            self.error = "That recovery key doesn't unlock this account."
        }
    }

    func recoveryKeyHandled(saved: Bool) {
        AccountSetup(paths: paths, secrets: secrets).recoveryKeyShown()
        guard var c = config else { return }
        c.recoveryKeyUnsaved = !saved
        try? c.save(paths)
        config = c
        step = .permissions
    }

    func finishSetup() async {
        step = .done
        do {
            try LoginItem.register()
            if LoginItem.status != .enabled {
                self.error = "Stickeez couldn't turn on its login item (\(LoginItem.describe(LoginItem.status))). It runs until you log out, then needs opening again."
            }
        } catch {
            self.error = "Stickeez couldn't add its login item (\(error.localizedDescription)). It runs until you log out, then needs opening again."
        }
        Launcher.ensureWatched()
        await startAgent()
    }
}
