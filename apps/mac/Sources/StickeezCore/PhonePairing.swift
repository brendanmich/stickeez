import Foundation
import StickeezCrypto

/// Pairing a phone from this Mac (plan §8.4, crypto spec §5). The window shows a QR code and a
/// typed code, each with its own secret. When a phone joins, this Mac checks that it knows one of
/// them and only then wraps the account key for that phone's key. The server only relays.
public actor PhonePairing {
    public enum Status: Equatable, Sendable {
        case waiting
        /// A phone joined with a wrong code; the pairing stays open for another try.
        case wrongCode(String)
        case paired(String)
        case failed(String)
    }

    public nonisolated let pairingId: String
    /// What the QR code encodes, and the 16-character code for typing.
    public nonisolated let qrText: String
    public nonisolated let code: String
    public nonisolated let expiresAt: Date
    public private(set) var status: Status = .waiting

    private let api: API
    private let session: Session
    private let userId: String
    private let epoch: UInt32
    private let accountKey: Data
    private let qrSecret: Data
    private let codeSecret: Data

    init(api: API, session: Session, userId: String, epoch: UInt32, accountKey: Data, start: API.PairingStart, qrSecret: Data, codeSecret: Data) {
        self.api = api
        self.session = session
        self.userId = userId
        self.epoch = epoch
        self.accountKey = accountKey
        self.qrSecret = qrSecret
        self.codeSecret = codeSecret
        pairingId = start.pairingId
        qrText = V1.formatPairingQr(pairingId: start.pairingId, secret: qrSecret)
        code = V1.formatPairingCode(lookup: start.lookup, secret: codeSecret)
        expiresAt = Date(timeIntervalSince1970: start.expiresAt / 1000)
    }

    static func start(api: API, session: Session, userId: String, epoch: UInt32, accountKey: Data) async throws -> PhonePairing {
        let start = try await api.startPairing(accessToken: session.token())
        return PhonePairing(api: api, session: session, userId: userId, epoch: epoch, accountKey: accountKey, start: start,
                            qrSecret: V1.randomPairingSecret(qr: true), codeSecret: V1.randomPairingSecret(qr: false))
    }

    /// Waits for a phone and handles it, reporting each change, until paired, failed or expired.
    public func run(every interval: TimeInterval = 1, onChange: @escaping @Sendable (Status) async -> Void) async -> Status {
        while !Task.isCancelled {
            do {
                let s = try await api.pairingStatus(pairingId, accessToken: session.token())
                switch s.state {
                case "joined":
                    try await handleJoin(s)
                    await onChange(status)
                case "expired": status = .failed("The code expired. Start again to get a new one.")
                case "failed": status = .failed("Too many wrong codes. Start again to get a new one.")
                case "done", "approved": break
                default: break
                }
            } catch {
                // A network blip: keep waiting until the code expires.
                if Date() > expiresAt { status = .failed("The code expired. Start again to get a new one.") }
            }
            if case .paired = status { return status }
            if case .failed = status { await onChange(status); return status }
            try? await Task.sleep(nanoseconds: UInt64(interval * 1e9))
        }
        return status
    }

    private func handleJoin(_ s: API.PairingStatus) async throws {
        guard let pub = s.phonePub.flatMap({ try? Base64URL.decode($0) }), let tag = s.tag.flatMap({ try? Base64URL.decode($0) }) else { return }
        let name = s.name ?? "phone"
        let secret = [qrSecret, codeSecret].first { V1.verifyPairingJoin(secret: $0, pairingId: pairingId, phonePub: pub, tag: tag) }
        guard let secret else {
            let state = try await api.rejectPairing(pairingId, accessToken: session.token())
            status = state == "failed" ? .failed("Too many wrong codes. Start again to get a new one.") : .wrongCode(name)
            return
        }
        let approval = try V1.approvePairing(secret: secret, pairingId: pairingId, phonePub: pub, userId: userId, epoch: epoch, ak: accountKey)
        try await api.approvePairing(pairingId, approval, accessToken: session.token())
        status = .paired(name)
    }

    public func cancel() async {
        if case .paired = status { return }
        try? await api.cancelPairing(pairingId, accessToken: session.token())
    }
}
