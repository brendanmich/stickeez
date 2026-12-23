import Foundation
import ServiceManagement
import StickeezCore

/// Headless subcommands for scripts and AI assistants (plan §4.2 "CLI mode"). They are read-only
/// and never print secrets, except `handoff-export`, which refuses to write to a terminal.
enum CLI {
    static let commands: Set<String> = [
        "version", "doctor", "status", "handoff-export", "handoff-import", "handoff-clear",
        "launch", "quit-running", "register-login-item", "unregister-login-item", "dry-run", "dev", "help", "--help",
    ]
    static let quitNotification = Notification.Name("org.stickeez.quit")
    /// Asks the running agent to scan now, so a changed setting takes effect straight away.
    static let scanNotification = Notification.Name("org.stickeez.scan")

    static func run(_ args: [String]) async -> Int32 {
        let json = args.contains("--json")
        switch args.first {
        case "version":
            print(Agent.version)
            return 0
        case "status":
            return status(json: json)
        case "doctor":
            return await doctor(json: json)
        case "handoff-export":
            return handoffExport()
        case "handoff-import":
            return handoffImport()
        case "handoff-clear":
            guard args.contains("--yes") else {
                FileHandle.standardError.write(Data("handoff-clear deletes this build's keychain items; pass --yes (scripts/mac/update.sh does).\n".utf8))
                return 2
            }
            let store = SecretStoreFactory.make(Paths())
            for name in SecretName.allCases { try? store.delete(name) }
            return 0
        case "launch":
            return await Launcher.run()
        case "quit-running":
            return await quitRunning()
        case "register-login-item":
            do { try LoginItem.register(); print(LoginItem.describe(LoginItem.status)); return LoginItem.status == .enabled ? 0 : 3 }
            catch { print("register failed: \(error.localizedDescription)"); return 1 }
        case "unregister-login-item":
            try? LoginItem.unregister()
            print(LoginItem.describe(LoginItem.status))
            return 0
        case "dry-run":
            // Plan §4.5: with it on, the agent logs what it would write into Stickies (logs/writes.log)
            // and writes nothing.
            let paths = Paths()
            switch args.dropFirst().first {
            case "on":
                try? paths.prepare()
                FileManager.default.createFile(atPath: paths.dryRunFlag.path, contents: Data())
            case "off": try? FileManager.default.removeItem(at: paths.dryRunFlag)
            case nil: break
            default: print("usage: Stickeez dry-run [on|off]"); return 2
            }
            if args.count > 1 {
                DistributedNotificationCenter.default().postNotificationName(scanNotification, object: nil, deliverImmediately: true)
            }
            print(WriteBack.isDryRun(paths) ? "Dry run is on: nothing is written into Stickies." : "Dry run is off.")
            return 0
        case "dev":
            return await Dev.run(Array(args.dropFirst()))
        default:
            print("""
            Usage: Stickeez [command]

              (no command)        Run the menu-bar app
              status [--json]     What the running agent is doing
              doctor [--json]     Check configuration, permissions, keychain, server and login item
              dry-run [on|off]    Log edits instead of writing them into Stickies
              version
            """)
            return 0
        }
    }

    static func output(_ value: some Encodable, json: Bool, text: String) {
        if json {
            let e = JSONEncoder()
            e.outputFormatting = [.prettyPrinted, .sortedKeys]
            e.dateEncodingStrategy = .iso8601
            print(String(decoding: (try? e.encode(value)) ?? Data(), as: UTF8.self))
        } else {
            print(text)
        }
    }

    static func status(json: Bool) -> Int32 {
        let paths = Paths()
        guard var status = AgentStatus.read(paths) else {
            output(["state": "notRunning"], json: json, text: "The agent hasn't run yet.")
            return 1
        }
        if kill(status.pid, 0) != 0 {
            status.state = "notRunning"
            status.detail = "Last seen \(status.updatedAt)"
        }
        let pushed = status.lastPushedAt.map { "\(Int(-$0.timeIntervalSinceNow)) s ago" } ?? "never"
        var text = "\(status.state)\(status.detail.map { ": \($0)" } ?? "")\nnotes: \(status.notes), queued: \(status.outbox), last pushed: \(pushed)"
        if status.dryRun == true {
            let waiting = status.waitingForStickies ?? 0
            text += "\ndry run: on" + (waiting > 0 ? ", \(waiting) not written" : "")
        } else if let waiting = status.waitingForStickies, waiting > 0 {
            let why = status.waitingReasons.map { " (\($0.joined(separator: ", ")))" } ?? ""
            text += "\nwaiting for Stickies to close: \(waiting)\(why)"
        }
        output(status, json: json, text: text)
        return status.state == "notRunning" ? 1 : 0
    }

    struct Check: Encodable {
        let name: String
        let ok: Bool
        let detail: String
    }

    static func doctor(json: Bool) async -> Int32 {
        let paths = Paths()
        let secrets = SecretStoreFactory.make(paths)
        var checks: [Check] = []
        let config = try? AgentConfig.load(paths)
        checks.append(Check(name: "configured", ok: config != nil, detail: config.map { "\($0.username) on \($0.serverURL.absoluteString)" } ?? "Not set up. Open Stickeez and sign in."))

        for name in [SecretName.refreshToken, .accountKey, .deviceKey] {
            let detail: String, ok: Bool
            do {
                ok = try secrets.get(name) != nil
                detail = ok ? "readable" : "missing"
            } catch SecretError.unreadableFromThisBuild {
                ok = false
                detail = "made by a different build; run scripts/mac/update.sh (secret handoff) or sign in again"
            } catch {
                ok = false
                detail = "\(error)"
            }
            checks.append(Check(name: "keychain_\(name.rawValue)", ok: ok, detail: detail))
        }

        // Permissions belong to whoever runs the check: run from a terminal, this process gets the
        // terminal's. So use what the running app last found, and probe here only without one.
        let status = AgentStatus.read(paths)
        let running = status.map { kill($0.pid, 0) == 0 } ?? false
        let from = running && status?.permissions != nil ? "the running app" : "this process (the app isn't running)"
        let p = (running ? status?.permissions : nil) ?? PermissionDoctor.check()
        checks.append(Check(name: "stickies_data_access", ok: p.stickiesData == .ok, detail: (p.stickiesData == .ok ? "ok" : (p.fix ?? p.stickiesData.rawValue)) + ", as seen by \(from)"))
        checks.append(Check(name: "full_disk_access", ok: p.fullDiskAccess, detail: (p.fullDiskAccess ? "on" : "off: turn on Stickeez in System Settings → Privacy & Security → Full Disk Access") + ", as seen by \(from)"))

        if let config {
            var req = URLRequest(url: config.serverURL.appendingPathComponent("healthz"))
            req.timeoutInterval = 10
            let result = try? await URLSession.shared.data(for: req)
            let ok = (result?.1 as? HTTPURLResponse)?.statusCode == 200
            checks.append(Check(name: "server_reachable", ok: ok, detail: ok ? config.serverURL.absoluteString : "GET /healthz failed"))
        }

        let login = LoginItem.status
        checks.append(Check(name: "login_item", ok: login == .enabled, detail: LoginItem.describe(login)))

        checks.append(Check(name: "agent_running", ok: running, detail: running ? "yes" : "no"))

        let ok = checks.allSatisfy(\.ok)
        struct Report: Encodable { let ok: Bool; let version: String; let checks: [Check] }
        output(Report(ok: ok, version: Agent.version, checks: checks), json: json,
               text: checks.map { "\($0.ok ? "ok  " : "FAIL")  \($0.name.padding(toLength: 26, withPad: " ", startingAt: 0)) \($0.detail)" }.joined(separator: "\n"))
        return ok ? 0 : 1
    }

    /// Asks the running agent to quit cleanly (exit 0, so launchd doesn't restart it) and waits.
    /// A distributed notification, not an Apple Event, so no Automation permission is needed.
    static func quitRunning() async -> Int32 {
        guard let status = AgentStatus.read(Paths()), kill(status.pid, 0) == 0 else { return 0 }
        DistributedNotificationCenter.default().postNotificationName(quitNotification, object: nil, deliverImmediately: true)
        for _ in 0..<100 {
            if kill(status.pid, 0) != 0 { return 0 }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        FileHandle.standardError.write(Data("The agent (pid \(status.pid)) didn't quit within 10 s.\n".utf8))
        return 1
    }

    /// Secret handoff, old build → new build (ADR 0001). Writes only into a pipe.
    static func handoffExport() -> Int32 {
        guard isatty(STDOUT_FILENO) == 0 else {
            FileHandle.standardError.write(Data("Refusing to print secrets to a terminal. scripts/mac/update.sh pipes this into the new build.\n".utf8))
            return 2
        }
        do {
            FileHandle.standardOutput.write(try SecretHandoff.export(from: SecretStoreFactory.make(Paths())))
            return 0
        } catch {
            FileHandle.standardError.write(Data("handoff-export failed: \(error)\n".utf8))
            return 1
        }
    }

    static func handoffImport() -> Int32 {
        let data = FileHandle.standardInput.readDataToEndOfFile()
        do {
            let n = try SecretHandoff.import(data, into: SecretStoreFactory.make(Paths()))
            print("Imported \(n) secrets.")
            return 0
        } catch {
            FileHandle.standardError.write(Data("handoff-import failed: \(error)\n".utf8))
            return 1
        }
    }
}

enum SecretStoreFactory {
    static var devMode: Bool { ProcessInfo.processInfo.environment["STICKEEZ_DEV"] == "1" }

    static func make(_ paths: Paths) -> SecretStore {
        devMode ? DevFileSecretStore(paths: paths) : KeychainStore()
    }
}

/// Development and end-to-end test commands. Refused unless STICKEEZ_DEV=1.
enum Dev {
    static func run(_ args: [String]) async -> Int32 {
        guard SecretStoreFactory.devMode else {
            FileHandle.standardError.write(Data("dev commands need STICKEEZ_DEV=1 (development and CI only)\n".utf8))
            return 2
        }
        let paths = Paths()
        let secrets = SecretStoreFactory.make(paths)
        func opt(_ name: String) -> String? {
            args.firstIndex(of: name).flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil }
        }
        switch args.first {
        case "create-account":
            guard let server = opt("--server").flatMap(URL.init(string:)), let invite = opt("--invite"), let username = opt("--username"),
                  let password = ProcessInfo.processInfo.environment["STICKEEZ_DEV_PASSWORD"] else {
                print("usage: STICKEEZ_DEV_PASSWORD=… Stickeez dev create-account --server URL --invite CODE --username NAME")
                return 2
            }
            do {
                let outcome = try await AccountSetup(paths: paths, secrets: secrets, deviceName: "Dev Mac").create(server: server, invite: invite, username: username, password: password)
                if case let .created(config, recoveryKey) = outcome {
                    // Dev only: the end-to-end test reads the recovery key to act as a second device.
                    let file = paths.root.appendingPathComponent("dev-recovery-key")
                    try recoveryKey.write(to: file, atomically: true, encoding: .utf8)
                    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
                    print("created \(config.username), device \(config.deviceId)")
                }
                return 0
            } catch {
                print("create-account failed: \(error)")
                return 1
            }
        case "run":
            guard let config = try? AgentConfig.load(paths) else { print("not set up"); return 1 }
            do {
                let agent = try Agent(paths: paths, config: config, secrets: secrets)
                await agent.start()
                let stop = DispatchSemaphore(value: 0)
                signal(SIGTERM, SIG_IGN)
                signal(SIGINT, SIG_IGN)
                let sources = [SIGTERM, SIGINT].map { sig -> DispatchSourceSignal in
                    let s = DispatchSource.makeSignalSource(signal: sig)
                    s.setEventHandler { stop.signal() }
                    s.resume()
                    return s
                }
                await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
                    DispatchQueue.global().async { stop.wait(); c.resume() }
                }
                _ = sources
                await agent.stop()
                return 0
            } catch {
                print("run failed: \(error)")
                return 1
            }
        case "pair":
            // Opens a pairing and writes its QR text and code to --out for the end-to-end test,
            // then approves the phone that joins. Run it while `dev run` is stopped: two processes
            // refreshing the same token would look like theft to the server.
            guard let out = opt("--out"), let config = try? AgentConfig.load(paths) else {
                print("usage: Stickeez dev pair --out FILE (after create-account)")
                return 2
            }
            do {
                let agent = try Agent(paths: paths, config: config, secrets: secrets)
                let pairing = try await agent.startPairing()
                let file = URL(fileURLWithPath: out)
                try JSONSerialization.data(withJSONObject: ["qr": pairing.qrText, "code": pairing.code]).write(to: file)
                try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
                let end = await pairing.run(every: 0.3) { status in
                    if case let .wrongCode(name) = status { print("wrong code from \(name)") }
                }
                print("pairing: \(end)")
                if case .paired = end { return 0 }
                return 1
            } catch {
                print("pair failed: \(error)")
                return 1
            }
        default:
            print("dev commands: create-account, run, pair")
            return 2
        }
    }
}
