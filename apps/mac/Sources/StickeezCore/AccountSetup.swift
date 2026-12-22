import Foundation
import StickeezCrypto

/// Creating or joining an account from this Mac (plan §8.4). Passwords and recovery keys pass
/// through here in memory only; they are never written to disk or logged.
public struct AccountSetup: Sendable {
    public let paths: Paths
    public let secrets: SecretStore
    public let deviceName: String
    let urlSession: URLSession

    public init(paths: Paths, secrets: SecretStore, deviceName: String = Host.current().localizedName ?? "Mac", urlSession: URLSession = .shared) {
        self.paths = paths
        self.secrets = secrets
        self.deviceName = deviceName
        self.urlSession = urlSession
    }

    public enum Outcome: Sendable {
        /// New keys were made. Show this recovery key once; it is not stored anywhere.
        case created(config: AgentConfig, recoveryKey: String)
        /// The account already has keys: ask for the recovery key (or pair, Phase 3).
        case needsUnlock(config: AgentConfig)
    }

    /// Creates an account with an invite. This Mac initializes its keys.
    public func create(server: URL, invite: String, username: String, password: String) async throws -> Outcome {
        let api = API(base: server, session: urlSession)
        let key = try DeviceKey.create(in: secrets)
        let response = try await api.createAccount(invite: invite, username: username, password: password, device: device(key))
        return try await finish(api: api, response: response, key: key)
    }

    /// Signs in to an existing account (a new Mac, a reinstall, or an admin created with the setup link).
    public func signIn(server: URL, username: String, password: String) async throws -> Outcome {
        let api = API(base: server, session: urlSession)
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
            throw APIError(status: 0, code: "no_recovery_envelope", message: "This account has no recovery key on the server.")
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
        let pending = PendingSetup.load(secrets).flatMap { $0.userId == config.userId ? $0 : nil }
        let token = response.accessToken

        if response.user.initialized {
            // An earlier attempt from this Mac may have stored its keys before its connection
            // dropped. If the server's recovery envelope is ours, finish that setup.
            if let pending, try await serverHasRecovery(pending, api: api, token: token) {
                _ = try await api.putEnvelopes(epoch: 1, [deviceEnvelope(pending, config: config, key: key)], accessToken: token)
                return try await complete(pending, config: &config, key: key)
            }
            try? secrets.delete(.pendingSetup)
            try config.save(paths)
            return .needsUnlock(config: config)
        }

        // First Mac on this account: make the account key and recovery key (§8.4 steps 2–4), or
        // reuse the ones from an attempt that didn't get through. They are kept until the user has
        // seen the recovery key, so an interrupted setup can be finished.
        let keys = try pending ?? PendingSetup.make(userId: config.userId)
        try keys.save(secrets)
        do {
            // Accepted either because this call initialized the account or because an earlier
            // attempt of ours did with the same recovery envelope. Either way they're the account's keys.
            _ = try await api.putEnvelopes(epoch: 1, [
                EnvelopeDTO(kind: "recovery", envelope: Base64URL.encode(keys.recovery)),
                deviceEnvelope(keys, config: config, key: key),
            ], accessToken: token)
        } catch let e as APIError where e.code == "already_initialized" || e.code == "wrong_epoch" {
            // Another Mac set this account up at the same moment: use its keys instead.
            try? secrets.delete(.pendingSetup)
            try config.save(paths)
            return .needsUnlock(config: config)
        }
        return try await complete(keys, config: &config, key: key)
    }

    private func serverHasRecovery(_ pending: PendingSetup, api: API, token: String) async throws -> Bool {
        let env = try await api.envelopes(accessToken: token)
        let recovery = env.envelopes.first { $0.kind == "recovery" }
        return env.epoch == 1 && recovery?.envelope == Base64URL.encode(pending.recovery)
    }

    private func deviceEnvelope(_ keys: PendingSetup, config: AgentConfig, key: KeyAgreementKey) throws -> EnvelopeDTO {
        let wrapped = try V1.wrapForDevice(
            userId: config.userId, epoch: 1, deviceId: config.deviceId, devicePublicKey: key.publicKeyX963, ak: keys.ak)
        return EnvelopeDTO(kind: "device", deviceId: config.deviceId, envelope: Base64URL.encode(wrapped))
    }

    /// The server has the keys: create the index, store the account key, show the recovery key.
    /// config.json comes last: with it the app counts as set up, so an interruption before then
    /// sends the user back to sign in, which finishes through the pending keys.
    private func complete(_ keys: PendingSetup, config: inout AgentConfig, key: KeyAgreementKey) async throws -> Outcome {
        config.keyEpoch = 1
        config.recoveryKeyUnsaved = true
        let engine = try SyncEngine(paths: paths, userId: config.userId, deviceId: config.deviceId, epoch: 1, accountKey: keys.ak)
        try await engine.createIndex(deviceName: deviceName, agreementPub: Base64URL.encode(key.publicKeyX963))
        try await engine.save()
        try secrets.set(.accountKey, keys.ak)
        try config.save(paths)
        return .created(config: config, recoveryKey: V1.formatRecoveryKey(keys.rk))
    }

    /// The recovery key still waiting to be shown, if setup stopped before the user saw it.
    public func unseenRecoveryKey(for config: AgentConfig) -> String? {
        guard let p = PendingSetup.load(secrets), p.userId == config.userId else { return nil }
        return V1.formatRecoveryKey(p.rk)
    }

    /// The user has seen the recovery key: forget it.
    public func recoveryKeyShown() {
        try? secrets.delete(.pendingSetup)
    }
}

/// A first setup's keys, in the keychain from before they are sent until the user has seen the
/// recovery key. Never written anywhere else.
struct PendingSetup: Codable {
    var userId: String
    var ak: Data
    var rk: Data
    /// The wrapped recovery envelope as sent, so a retry sends the identical one.
    var recovery: Data

    static func make(userId: String) throws -> PendingSetup {
        let ak = V1.randomBytes(32), rk = V1.randomBytes(32)
        return PendingSetup(userId: userId, ak: ak, rk: rk, recovery: try V1.wrapRecovery(userId: userId, epoch: 1, rk: rk, ak: ak))
    }

    static func load(_ secrets: SecretStore) -> PendingSetup? {
        guard let data = try? secrets.get(.pendingSetup) else { return nil }
        return try? JSONDecoder().decode(PendingSetup.self, from: data)
    }

    func save(_ secrets: SecretStore) throws {
        try secrets.set(.pendingSetup, try JSONEncoder().encode(self))
    }
}
