import Foundation
import StickeezCrypto
import Testing
@testable import StickeezCore

/// Just enough of the server's key endpoints, behind URLProtocol, to interrupt a setup.
final class FakeKeyServer: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var keyEpoch: Int?
    nonisolated(unsafe) static var recovery: String?
    /// Store the next PUT, then fail as if the response had been lost.
    nonisolated(unsafe) static var dropNextPutResponse = false
    /// Every login reports an uninitialized account (two Macs signing in at the same moment).
    nonisolated(unsafe) static var loginsSeeUninitialized = false
    static let userId = Base64URL.encode(Data(repeating: 7, count: 16))

    static func reset() {
        keyEpoch = nil; recovery = nil; dropNextPutResponse = false; loginsSeeUninitialized = false
    }

    static func session() -> URLSession {
        let c = URLSessionConfiguration.ephemeral
        c.protocolClasses = [FakeKeyServer.self]
        return URLSession(configuration: c)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let body = request.httpBody ?? request.httpBodyStream.map(Self.read) ?? Data()
        let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] ?? [:]
        switch (request.httpMethod ?? "", request.url!.path) {
        case ("POST", "/v1/auth/login"):
            let initialized = Self.keyEpoch != nil && !Self.loginsSeeUninitialized
            respond(200, [
                "accessToken": "access", "accessTokenExpiresAt": Date().timeIntervalSince1970 * 1000 + 900_000,
                "refreshToken": "refresh", "deviceId": Base64URL.encode(V1.randomBytes(16)),
                "user": ["id": Self.userId, "username": "alice", "role": "user", "initialized": initialized, "keyEpoch": Self.keyEpoch as Any],
            ])
        case ("GET", "/v1/keys/envelopes"):
            respond(200, ["epoch": Self.keyEpoch as Any, "envelopes": Self.recovery.map { [["kind": "recovery", "envelope": $0]] } ?? []])
        case ("PUT", "/v1/keys/envelopes"):
            let envelopes = json["envelopes"] as? [[String: Any]] ?? []
            let initializing = Self.keyEpoch == nil
            if let r = envelopes.first(where: { $0["kind"] as? String == "recovery" })?["envelope"] as? String {
                if let existing = Self.recovery, existing != r {
                    return respond(409, ["error": ["code": "already_initialized", "message": "This account already has a recovery key."]])
                }
                Self.recovery = r
            }
            Self.keyEpoch = 1
            if Self.dropNextPutResponse {
                Self.dropNextPutResponse = false
                return client!.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
            }
            respond(200, ["epoch": 1, "initialized": initializing])
        default:
            respond(404, ["error": ["code": "not_found", "message": "no"]])
        }
    }

    private func respond(_ status: Int, _ obj: [String: Any]) {
        let data = try! JSONSerialization.data(withJSONObject: obj)
        client!.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client!.urlProtocol(self, didLoad: data)
        client!.urlProtocolDidFinishLoading(self)
    }

    private static func read(_ stream: InputStream) -> Data {
        stream.open(); defer { stream.close() }
        var data = Data(), buf = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable { let n = stream.read(&buf, maxLength: buf.count); if n <= 0 { break }; data.append(buf, count: n) }
        return data
    }
}

@Suite(.serialized) struct AccountSetupTests {
    let server = URL(string: "https://notes.example.com")!

    func setup(_ secrets: SecretStore = MemorySecretStore(), paths: Paths = tempPaths()) -> AccountSetup {
        AccountSetup(paths: paths, secrets: secrets, deviceName: "Test Mac", urlSession: FakeKeyServer.session())
    }

    @Test func aSetupWhoseResponseWasLostFinishesOnRetryWithTheSameRecoveryKey() async throws {
        FakeKeyServer.reset()
        let secrets = MemorySecretStore(), paths = tempPaths()
        let s = setup(secrets, paths: paths)
        FakeKeyServer.dropNextPutResponse = true
        await #expect(throws: (any Error).self) { try await s.signIn(server: server, username: "alice", password: "pw") }
        #expect(FakeKeyServer.keyEpoch == 1) // the server did store the keys

        guard case let .created(config, key) = try await s.signIn(server: server, username: "alice", password: "pw") else {
            Issue.record("expected the interrupted setup to finish"); return
        }
        let ak = try V1.unwrapRecovery(userId: config.userId, epoch: 1, rk: V1.parseRecoveryKey(key),
                                       envelope: Base64URL.decode(FakeKeyServer.recovery!))
        #expect(try secrets.get(.accountKey) == ak) // the recovery key shown opens the server's envelope
        #expect(config.recoveryKeyUnsaved)
        let engine = try SyncEngine(paths: paths, userId: config.userId, deviceId: config.deviceId, epoch: 1, accountKey: ak)
        #expect(await engine.hasIndex)

        // Until the user has seen it, the key is offered again (after a quit or crash).
        #expect(s.unseenRecoveryKey(for: config) == key)
        s.recoveryKeyShown()
        #expect(s.unseenRecoveryKey(for: config) == nil)
    }

    @Test func theSecondOfTwoMacsSettingUpAtOnceUnlocksWithTheFirstOnesKeys() async throws {
        FakeKeyServer.reset()
        FakeKeyServer.loginsSeeUninitialized = true
        let first = setup(), secondSecrets = MemorySecretStore(), second = setup(secondSecrets)
        guard case .created = try await first.signIn(server: server, username: "alice", password: "pw") else {
            Issue.record("first Mac should create the keys"); return
        }
        let recovery = FakeKeyServer.recovery
        guard case .needsUnlock = try await second.signIn(server: server, username: "alice", password: "pw") else {
            Issue.record("second Mac should be asked to unlock"); return
        }
        #expect(FakeKeyServer.recovery == recovery) // the first Mac's recovery key still works
        #expect(try secondSecrets.get(.accountKey) == nil)
        #expect(try secondSecrets.get(.pendingSetup) == nil)
    }
}
