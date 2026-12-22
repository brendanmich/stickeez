import Foundation
import StickeezCrypto

/// Pairing a phone from this Mac (plan §8.4, crypto spec §5). The window shows a QR code and a
/// typed code, each with its own secret. When a phone joins, this Mac checks that it knows one of
/// them and only then wraps the account key for that phone's key. The server only relays.
///
/// The join tag lets whoever relays it test guesses of the 60-bit typed code offline, so the time
/// limit and the number of wrong codes are enforced here, not taken from the server: a server
/// that kept the pairing "open" can't buy itself time to search.
public actor PhonePairing {
    public enum Status: Equatable, Sendable {
        case waiting
        /// A phone joined with a wrong code; the pairing stays open for another try.
        case wrongCode(String)
        case paired(String)
        case failed(String)
    }

    /// Plan §8.4: single use, 10 minutes, 5 attempts.
    public static let lifetime: TimeInterval = 10 * 60
    public static let maxWrongCodes = 5

    public nonisolated let pairingId: String
    /// What the QR code encodes, and the 16-character code for typing.
    public nonisolated let qrText: String
    public nonisolated let code: String
    /// The earlier of the server's expiry and our own `lifetime` from the start.
    public nonisolated let expiresAt: Date
    public private(set) var status: Status = .waiting

    private let api: API
    private let session: Session
    private let userId: String
    private let epoch: UInt32
    private let accountKey: Data
    private let qrSecret: Data
    private let codeSecret: Data
    private var wrongCodes = 0
    private var lastPhone: String?
    /// Set once this Mac sent its approval, even if the answer was lost: never cancel after that.
    private var approvalSent = false

    init(api: API, session: Session, userId: String, epoch: UInt32, accountKey: Data, start: API.PairingStart, qrSecret: Data, codeSecret: Data, now: Date = Date()) {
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
        expiresAt = min(Date(timeIntervalSince1970: start.expiresAt / 1000), now.addingTimeInterval(Self.lifetime))
    }

    static func start(api: API, session: Session, userId: String, epoch: UInt32, accountKey: Data) async throws -> PhonePairing {
        let start = try await api.startPairing(accessToken: session.token())
        return PhonePairing(api: api, session: session, userId: userId, epoch: epoch, accountKey: accountKey, start: start,
                            qrSecret: V1.randomPairingSecret(qr: true), codeSecret: V1.randomPairingSecret(qr: false))
    }

    private static let expired = "The code expired. Get a new code to try again."
    private static let tooManyWrong = "Too many wrong codes were entered. Get a new code to try again."

    /// Waits for a phone and handles it, reporting each change, until paired, failed or expired.
    public func run(every interval: TimeInterval = 1, onChange: @escaping @Sendable (Status) async -> Void) async -> Status {
        while !Task.isCancelled {
            if Date() >= expiresAt {
                await finish(.failed(Self.expired), onChange)
                return status
            }
            do {
                let s = try await api.pairingStatus(pairingId, accessToken: session.token())
                switch s.state {
                case "joined":
                    try await handleJoin(s)
                    await onChange(status)
                case "approved", "done":
                    // Our approval went through even though its answer didn't reach us.
                    if approvalSent { status = .paired(lastPhone ?? "Your phone") }
                case "expired": status = .failed(Self.expired)
                case "failed": status = .failed(Self.tooManyWrong)
                default: break
                }
            } catch let e as APIError where e.isUnauthorized {
                status = .failed("This Mac is signed out. Sign in again in Settings, then pair.")
            } catch {
                // A network blip: keep waiting until the code expires.
            }
            if case .paired = status { await onChange(status); return status }
            if case .failed = status { await finish(status, onChange); return status }
            try? await Task.sleep(nanoseconds: UInt64(interval * 1e9))
        }
        return status
    }

    private func finish(_ s: Status, _ onChange: @Sendable (Status) async -> Void) async {
        status = s
        await cancel()
        await onChange(s)
    }

    private func handleJoin(_ s: API.PairingStatus) async throws {
        guard let pub = s.phonePub.flatMap({ try? Base64URL.decode($0) }), let tag = s.tag.flatMap({ try? Base64URL.decode($0) }) else { return }
        let name = s.name ?? "phone"
        let secret = [qrSecret, codeSecret].first { V1.verifyPairingJoin(secret: $0, pairingId: pairingId, phonePub: pub, tag: tag) }
        guard let secret, Date() < expiresAt else {
            wrongCodes += 1
            let state = try await api.rejectPairing(pairingId, accessToken: session.token())
            status = state == "failed" || wrongCodes >= Self.maxWrongCodes ? .failed(Self.tooManyWrong) : .wrongCode(name)
            return
        }
        let approval = try V1.approvePairing(secret: secret, pairingId: pairingId, phonePub: pub, userId: userId, epoch: epoch, ak: accountKey)
        lastPhone = name
        approvalSent = true
        try await api.approvePairing(pairingId, approval, accessToken: session.token())
        status = .paired(name)
    }

    /// Closes the pairing on the server, unless a phone was approved (it still has to collect it).
    public func cancel() async {
        if approvalSent { return }
        try? await api.cancelPairing(pairingId, accessToken: session.token())
    }
}
