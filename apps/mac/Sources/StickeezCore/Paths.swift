import Foundation

/// Where the agent keeps its state: `~/Library/Application Support/stickeez/`. `STICKEEZ_HOME`
/// overrides it for tests and development.
public struct Paths: Sendable {
    public let root: URL

    public init(root: URL? = nil) {
        if let root {
            self.root = root
        } else if let override = ProcessInfo.processInfo.environment["STICKEEZ_HOME"], !override.isEmpty {
            self.root = URL(fileURLWithPath: override)
        } else {
            self.root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
                .appendingPathComponent("stickeez")
        }
    }

    public var config: URL { root.appendingPathComponent("config.json") }
    public var state: URL { root.appendingPathComponent("state.json") }
    public var outbox: URL { root.appendingPathComponent("outbox.json") }
    /// Written by the running agent for `stickeez status --json`. Never contains secrets.
    public var status: URL { root.appendingPathComponent("status.json") }
    /// Written just before a deliberate Quit, so the launcher can tell Quit from a crash.
    public var quitMarker: URL { root.appendingPathComponent("quit-requested") }
    public var docs: URL { root.appendingPathComponent("docs", isDirectory: true) }
    public var backups: URL { root.appendingPathComponent("backups", isDirectory: true) }
    public var logs: URL { root.appendingPathComponent("logs", isDirectory: true) }
    /// Present while the developer "Dry run" switch is on: writes into Stickies are only logged.
    public var dryRunFlag: URL { root.appendingPathComponent("dry-run") }

    /// Creates the directories (mode 0700) and keeps them out of Time Machine: Stickies itself is
    /// the user-visible copy (plan §4.2).
    public func prepare() throws {
        let fm = FileManager.default
        for dir in [root, docs, backups, logs] {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        }
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var r = root
        try? r.setResourceValues(values)
    }
}

/// Writes JSON atomically with mode 0600.
func writeJSON<T: Encodable>(_ value: T, to url: URL) throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    encoder.dateEncodingStrategy = .millisecondsSince1970
    try encoder.encode(value).write(to: url, options: [.atomic])
    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
}

func readJSON<T: Decodable>(_ type: T.Type, from url: URL) throws -> T? {
    guard FileManager.default.fileExists(atPath: url.path) else { return nil }
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .millisecondsSince1970
    return try decoder.decode(type, from: Data(contentsOf: url))
}
