import CryptoKit
import Foundation
import StickeezCrypto

/// Non-secret account settings, in `config.json`.
public struct AgentConfig: Codable, Equatable, Sendable {
    public var serverURL: URL
    public var userId: String
    public var username: String
    public var deviceId: String
    public var keyEpoch: UInt32
    /// Set while the user hasn't confirmed saving the recovery key (plan §8.4, step 3).
    public var recoveryKeyUnsaved: Bool

    public init(serverURL: URL, userId: String, username: String, deviceId: String, keyEpoch: UInt32, recoveryKeyUnsaved: Bool) {
        self.serverURL = serverURL; self.userId = userId; self.username = username
        self.deviceId = deviceId; self.keyEpoch = keyEpoch; self.recoveryKeyUnsaved = recoveryKeyUnsaved
    }

    public static func load(_ paths: Paths) throws -> AgentConfig? { try readJSON(AgentConfig.self, from: paths.config) }
    public func save(_ paths: Paths) throws { try writeJSON(self, to: paths.config) }
}

/// The device key-agreement key: in the Secure Enclave when there is one (ADR 0004), otherwise a
/// software key. The secret store holds the SE's opaque blob, or the software key's raw bytes,
/// prefixed with one byte saying which.
public enum DeviceKey {
    static let secureEnclaveTag: UInt8 = 1, softwareTag: UInt8 = 2

    public static func create(in store: SecretStore) throws -> KeyAgreementKey {
        if SecureEnclave.isAvailable, let se = try? SecureEnclave.P256.KeyAgreement.PrivateKey() {
            try store.set(.deviceKey, Data([secureEnclaveTag]) + se.dataRepresentation)
            return se
        }
        let sw = P256.KeyAgreement.PrivateKey()
        try store.set(.deviceKey, Data([softwareTag]) + sw.rawRepresentation)
        return sw
    }

    public static func load(from store: SecretStore) throws -> KeyAgreementKey? {
        guard let data = try store.get(.deviceKey), let tag = data.first else { return nil }
        let body = data.dropFirst()
        switch tag {
        case secureEnclaveTag: return try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: body)
        case softwareTag: return try P256.KeyAgreement.PrivateKey(rawRepresentation: body)
        default: return nil
        }
    }
}
