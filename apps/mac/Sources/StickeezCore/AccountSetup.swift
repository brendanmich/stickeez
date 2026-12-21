import Foundation
import StickeezCrypto

/// Creating or joining an account from this Mac (plan §8.4). Passwords and recovery keys pass
/// through here in memory only; they are never written to disk or logged.
public struct AccountSetup: Sendable {
    public let paths: Paths
    public let secrets: SecretStore
    public let deviceName: String

    public init(paths: Paths, secrets: SecretStore, deviceName: String = Host.current().localizedName ?? "Mac") {
        self.paths = paths
        self.secrets = secrets
        self.deviceName = deviceName
    }

    public enum Outcome: Sendable {
        /// New keys were made. Show this recovery key once; it is not stored anywhere.
        case created(config: AgentConfig, recoveryKey: String)
        /// The account already has keys: ask for the recovery key (or pair, Phase 3).
        case needsUnlock(config: AgentConfig)
    }

    /// Creates an account with an invite. This Mac initializes its keys.
    public func create(server: URL, invite: String, username: String, password: String) async throws -> Outcome {
        let api = API(base: server)
        let key = try DeviceKey.create(in: secrets)
        let response = try await api.createAccount(invite: invite, username: username, password: password, device: device(key))
        return try await finish(api: api, response: response, key: key)
    }

    /// Signs in to an existing account (a new Mac, a reinstall, or an admin created with the setup link).
    public func signIn(server: URL, username: String, password: String) async throws -> Outcome {
        let api = API(base: server)
        let key = try DeviceKey.create(in: secrets)
        let response = try await api.login(username: username, password: password, device: device(key))
        return try await finish(api: api, response: response, key: key)
    }

    /// Unwraps the account key with the recovery key (on a Mac that signed in to an existing account).
    public func unlock(config: AgentConfig, recoveryKey: String) async throws -> AgentConfig {
        let rk = try V1.parseRecoveryKey(recoveryKey)
        let api = API(base: config.serverURL)
        let session = Session(api: api, secrets: secrets)
        let env = try await api.envelopes(accessToken: session.token())
        guard let epoch = env.epoch, let recovery = env.envelopes.first(where: { $0.kind == "recovery" }) else {
            throw APIError(status: 0, code: "no_recovery_envelope", message: "This account has no recovery key on the server")
        }
        let ak = try V1.unwrapRecovery(userId: config.userId, epoch: epoch, rk: rk, envelope: Base64URL.decode(recovery.envelope))
        try secrets.set(.accountKey, ak)
        var c = config
        c.keyEpoch = epoch
        c.recoveryKeyUnsaved = false
        try c.save(paths)
        return c
    }

    private func device(_ key: KeyAgreementKey) -> API.Device {
        API.Device(name: deviceName, agreementPub: Base64URL.encode(key.publicKeyX963))
    }

    private func finish(api: API, response: SessionResponse, key: KeyAgreementKey) async throws -> Outcome {
        try Session.store(response, in: secrets)
        try paths.prepare()
        var config = AgentConfig(
            serverURL: api.base, userId: response.user.id, username: response.user.username,
            deviceId: response.deviceId, keyEpoch: response.user.keyEpoch ?? 1, recoveryKeyUnsaved: false)
        guard !response.user.initialized else {
            try config.save(paths)
            return .needsUnlock(config: config)
        }

        // First Mac on this account: make the account key and recovery key (§8.4 steps 2–4).
        let ak = V1.randomBytes(32), rk = V1.randomBytes(32)
        let recovery = try V1.wrapRecovery(userId: config.userId, epoch: 1, rk: rk, ak: ak)
        let selfEnvelope = try V1.wrapForDevice(
            userId: config.userId, epoch: 1, deviceId: config.deviceId, devicePublicKey: key.publicKeyX963, ak: ak)
        try secrets.set(.accountKey, ak)
        _ = try await api.putEnvelopes(epoch: 1, [
            EnvelopeDTO(kind: "recovery", envelope: Base64URL.encode(recovery)),
            EnvelopeDTO(kind: "device", deviceId: config.deviceId, envelope: Base64URL.encode(selfEnvelope)),
        ], accessToken: response.accessToken)
        config.keyEpoch = 1
        config.recoveryKeyUnsaved = true
        try config.save(paths)

        let engine = try SyncEngine(paths: paths, userId: config.userId, deviceId: config.deviceId, epoch: 1, accountKey: ak)
        try await engine.createIndex(deviceName: deviceName, agreementPub: Base64URL.encode(key.publicKeyX963))
        try await engine.save()
        return .created(config: config, recoveryKey: V1.formatRecoveryKey(rk))
    }
}
