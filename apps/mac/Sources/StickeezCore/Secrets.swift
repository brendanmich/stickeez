import Foundation
import Security

/// The agent's secrets: refresh token, account keys, device key. Never printed or logged.
public enum SecretName: String, CaseIterable, Sendable {
    case refreshToken = "refresh-token"
    case accountKey = "account-key"
    /// Secure Enclave `dataRepresentation`, or a software P-256 raw private key (ADR 0004).
    case deviceKey = "device-key"
    /// The first Mac's new keys until the user has seen the recovery key (`PendingSetup`).
    case pendingSetup = "pending-setup"
}

public protocol SecretStore: Sendable {
    func get(_ name: SecretName) throws -> Data?
    func set(_ name: SecretName, _ value: Data) throws
    func delete(_ name: SecretName) throws
}

public enum SecretError: Error, Equatable {
    /// The item exists but this build can't read it: it was made by another build (ADR 0001,
    /// finding 6). Recover with the secret handoff or by signing in again.
    case unreadableFromThisBuild
    case keychain(OSStatus)
}

/// Generic-password items in the login keychain, service `org.stickeez.agent`. Without an
/// Apple Team ID each item is bound to the build that created it (ADR 0001).
public struct KeychainStore: SecretStore {
    public let service: String

    public init(service: String = "org.stickeez.agent") {
        self.service = service
    }

    private func query(_ name: SecretName) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: name.rawValue]
    }

    public func get(_ name: SecretName) throws -> Data? {
        var q = query(name)
        q[kSecReturnData as String] = true
        // Deprecated, but it is what ADR 0001 verified: a read of another build's item fails
        // silently (errSecAuthFailed) instead of showing a keychain access prompt.
        q[kSecUseAuthenticationUI as String] = kSecUseAuthenticationUIFail
        var out: AnyObject?
        let status = SecItemCopyMatching(q as CFDictionary, &out)
        switch status {
        case errSecSuccess: return out as? Data
        case errSecItemNotFound: return nil
        case errSecAuthFailed, errSecInteractionNotAllowed: throw SecretError.unreadableFromThisBuild
        default: throw SecretError.keychain(status)
        }
    }

    public func set(_ name: SecretName, _ value: Data) throws {
        // Delete first: an item left by another build can't be updated, only replaced.
        try? delete(name)
        var q = query(name)
        q[kSecValueData as String] = value
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        q[kSecAttrLabel as String] = "stickeez (\(name.rawValue))"
        let status = SecItemAdd(q as CFDictionary, nil)
        guard status == errSecSuccess else { throw SecretError.keychain(status) }
    }

    public func delete(_ name: SecretName) throws {
        let status = SecItemDelete(query(name) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw SecretError.keychain(status) }
    }
}

/// For tests only.
public final class MemorySecretStore: SecretStore, @unchecked Sendable {
    private var items: [SecretName: Data] = [:]
    private let lock = NSLock()
    public init() {}
    public func get(_ name: SecretName) throws -> Data? { lock.withLock { items[name] } }
    public func set(_ name: SecretName, _ value: Data) throws { lock.withLock { items[name] = value } }
    public func delete(_ name: SecretName) throws { _ = lock.withLock { items.removeValue(forKey: name) } }
}

/// The update-time secret handoff (ADR 0001, decision 3): the installed build exports its secrets
/// straight into the new build's stdin. The format is a single JSON object of base64 values.
public enum SecretHandoff {
    public static func export(from store: SecretStore) throws -> Data {
        var out: [String: String] = [:]
        for name in SecretName.allCases {
            if let v = try store.get(name) { out[name.rawValue] = v.base64EncodedString() }
        }
        return try JSONSerialization.data(withJSONObject: out)
    }

    public static func `import`(_ data: Data, into store: SecretStore) throws -> Int {
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: String] else { return 0 }
        var n = 0
        for (k, v) in obj {
            guard let name = SecretName(rawValue: k), let bytes = Data(base64Encoded: v) else { continue }
            try store.set(name, bytes)
            n += 1
        }
        return n
    }
}

/// Development and CI only (`STICKEEZ_DEV=1`): secrets as 0600 files under the state folder, so
/// end-to-end tests don't touch the login keychain. Never used by the installed app.
public struct DevFileSecretStore: SecretStore {
    let dir: URL

    public init(paths: Paths) {
        dir = paths.root.appendingPathComponent("dev-secrets", isDirectory: true)
    }

    private func url(_ name: SecretName) -> URL { dir.appendingPathComponent(name.rawValue) }

    public func get(_ name: SecretName) throws -> Data? {
        FileManager.default.fileExists(atPath: url(name).path) ? try Data(contentsOf: url(name)) : nil
    }

    public func set(_ name: SecretName, _ value: Data) throws {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try value.write(to: url(name), options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url(name).path)
    }

    public func delete(_ name: SecretName) throws {
        try? FileManager.default.removeItem(at: url(name))
    }
}
