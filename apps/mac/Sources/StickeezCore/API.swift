import Foundation
import StickeezCrypto

/// An error returned by the server (`{ error: { code, message } }`) or the network.
public struct APIError: Error, Equatable, Sendable, CustomStringConvertible {
    public let status: Int
    public let code: String
    public let message: String

    public var description: String { "\(message) (\(code))" }
    public static func network(_ message: String) -> APIError { APIError(status: 0, code: "network", message: message) }
    public var isUnauthorized: Bool { status == 401 }
}

public struct SessionResponse: Decodable, Sendable {
    public struct User: Decodable, Sendable {
        public let id: String
        public let username: String
        public let role: String
        public let initialized: Bool
        public let keyEpoch: UInt32?
    }
    public let accessToken: String
    /// Unix milliseconds.
    public let accessTokenExpiresAt: Double
    public let refreshToken: String?
    public let deviceId: String
    public let user: User
}

public struct EnvelopeDTO: Codable, Equatable, Sendable {
    public var kind: String
    public var deviceId: String?
    public var credentialId: String?
    public var envelope: String

    public init(kind: String, deviceId: String? = nil, credentialId: String? = nil, envelope: String) {
        self.kind = kind; self.deviceId = deviceId; self.credentialId = credentialId; self.envelope = envelope
    }
}

/// The server's HTTP API (§7.4). Sends no Origin header, so the server treats it as a Mac
/// (browsers always send one).
public struct API: Sendable {
    public let base: URL
    let session: URLSession

    public init(base: URL, session: URLSession = .shared) {
        self.base = base
        self.session = session
    }

    public struct Device: Encodable, Sendable {
        let kind = "mac"
        let name: String
        let agreementPub: String?
    }

    public func createAccount(invite: String, username: String, password: String, device: Device) async throws -> SessionResponse {
        try await send("POST", "/v1/accounts", body: ["invite": AnyEncodable(invite), "username": AnyEncodable(username), "password": AnyEncodable(password), "device": AnyEncodable(device)])
    }

    public func login(username: String, password: String, device: Device) async throws -> SessionResponse {
        try await send("POST", "/v1/auth/login", body: ["username": AnyEncodable(username), "password": AnyEncodable(password), "device": AnyEncodable(device)])
    }

    public func refresh(_ refreshToken: String) async throws -> SessionResponse {
        try await send("POST", "/v1/auth/refresh", body: ["refreshToken": AnyEncodable(refreshToken)])
    }

    public func logout(accessToken: String) async throws {
        let _: Empty = try await send("POST", "/v1/auth/logout", token: accessToken)
    }

    public struct Envelopes: Decodable, Sendable {
        public let epoch: UInt32?
        public let envelopes: [EnvelopeDTO]
    }

    public func envelopes(accessToken: String) async throws -> Envelopes {
        try await send("GET", "/v1/keys/envelopes", token: accessToken)
    }

    public struct PutEnvelopesResult: Decodable, Sendable { public let epoch: UInt32; public let initialized: Bool }

    public func putEnvelopes(epoch: UInt32, _ envelopes: [EnvelopeDTO], accessToken: String) async throws -> PutEnvelopesResult {
        try await send("PUT", "/v1/keys/envelopes", body: ["epoch": AnyEncodable(epoch), "envelopes": AnyEncodable(envelopes)], token: accessToken)
    }

    // MARK: Pairing a phone (§8.4)

    public struct PairingStart: Decodable, Sendable { public let pairingId: String; public let lookup: UInt32; public let expiresAt: Double }
    public struct PairingStatus: Decodable, Sendable {
        public let state: String
        public let phonePub: String?
        public let tag: String?
        public let name: String?
        public let expiresAt: Double
    }
    struct PairingResult: Decodable { let state: String }

    public func startPairing(accessToken: String) async throws -> PairingStart {
        try await send("POST", "/v1/pairing", token: accessToken)
    }

    public func pairingStatus(_ id: String, accessToken: String) async throws -> PairingStatus {
        try await send("GET", "/v1/pairing/\(id)", token: accessToken)
    }

    public func approvePairing(_ id: String, _ approval: V1.PairingApproval, accessToken: String) async throws {
        let _: PairingResult = try await send("POST", "/v1/pairing/\(id)/approve", body: [
            "ephPub": AnyEncodable(Base64URL.encode(approval.ephPub)),
            "envelope": AnyEncodable(Base64URL.encode(approval.envelope)),
            "tag": AnyEncodable(Base64URL.encode(approval.tag)),
        ], token: accessToken)
    }

    /// Returns the pairing's state afterwards: "open" (another try) or "failed".
    public func rejectPairing(_ id: String, accessToken: String) async throws -> String {
        let r: PairingResult = try await send("POST", "/v1/pairing/\(id)/reject", token: accessToken)
        return r.state
    }

    public func cancelPairing(_ id: String, accessToken: String) async throws {
        let _: Empty = try await send("DELETE", "/v1/pairing/\(id)", token: accessToken)
    }

    public var syncURL: URL {
        var c = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        c.scheme = base.scheme == "https" ? "wss" : "ws"
        c.path = "/v1/sync"
        return c.url!
    }

    // MARK: Plumbing

    struct Empty: Decodable {}
    struct ErrorBody: Decodable {
        struct E: Decodable { let code: String; let message: String }
        let error: E
    }

    func send<T: Decodable>(_ method: String, _ path: String, body: [String: AnyEncodable]? = nil, token: String? = nil) async throws -> T {
        var req = URLRequest(url: base.appendingPathComponent(path))
        req.httpMethod = method
        req.timeoutInterval = 30
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(body)
        }
        let data: Data, response: URLResponse
        do {
            (data, response) = try await session.data(for: req)
        } catch {
            throw APIError.network(error.localizedDescription)
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let e = try? JSONDecoder().decode(ErrorBody.self, from: data)
            throw APIError(status: status, code: e?.error.code ?? "http_\(status)", message: e?.error.message ?? "Something went wrong (HTTP \(status)). Try again.")
        }
        if T.self == Empty.self { return Empty() as! T }
        return try JSONDecoder().decode(T.self, from: data)
    }
}

public struct AnyEncodable: Encodable, Sendable {
    private let encodeFn: @Sendable (Encoder) throws -> Void
    public init<T: Encodable & Sendable>(_ value: T) { encodeFn = { try value.encode(to: $0) } }
    public func encode(to encoder: Encoder) throws { try encodeFn(encoder) }
}
