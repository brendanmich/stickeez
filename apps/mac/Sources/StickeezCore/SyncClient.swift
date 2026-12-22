import Foundation

/// Drives a SyncEngine over WebSocket /v1/sync (§7.3): auth → hello → pull to the head → push the
/// outbox → stay live. Reconnects with exponential backoff and jitter.
public actor SyncClient {
    public enum Connection: Equatable, Sendable {
        case disconnected(String?)
        case connecting
        case catchingUp
        case live
        case signedOut(String)
    }

    let api: API
    let session: Session
    let engine: SyncEngine
    private var onChange: @Sendable () async -> Void
    private var task: URLSessionWebSocketTask?
    private var runner: Task<Void, Never>?
    private var reauth: Task<Void, Never>?
    private var inFlight = Set<String>()
    /// Account-wide hold (rate limit, quota): no pushes until then.
    private var retryAfter: Date?
    /// Blobs the server refused for their own reasons, held back on their own so the rest still go.
    private var itemRetryAfter: [String: Date] = [:]
    /// Set when a connection reached live, so the next disconnect retries quickly again.
    private var reachedLive = false
    public private(set) var connection: Connection = .disconnected(nil)
    public private(set) var lastError: String?

    public init(api: API, session: Session, engine: SyncEngine, onChange: @escaping @Sendable () async -> Void = {}) {
        self.api = api
        self.session = session
        self.engine = engine
        self.onChange = onChange
    }

    public func setOnChange(_ f: @escaping @Sendable () async -> Void) {
        onChange = f
    }

    public func start() {
        guard runner == nil else { return }
        runner = Task { await self.loop() }
    }

    public func stop() {
        runner?.cancel()
        runner = nil
        reauth?.cancel()
        task?.cancel(with: .goingAway, reason: nil)
        task = nil
        connection = .disconnected(nil)
    }

    /// Reconnect now (wake from sleep, network change).
    public func reconnect() {
        task?.cancel(with: .goingAway, reason: nil)
    }

    /// New items are in the outbox; send them if connected.
    public func kick() async {
        guard connection == .live else { return }
        await flush()
    }

    // MARK: Loop

    private func loop() async {
        var attempt = 0
        while !Task.isCancelled {
            reachedLive = false
            do {
                try await serve()
                attempt = 0
            } catch let error as APIError where error.isUnauthorized {
                if case .signedOut = await session.state {
                    connection = .signedOut(error.message)
                    await onChange()
                    return
                }
            } catch {
                lastError = String(describing: error)
            }
            if Task.isCancelled { return }
            connection = .disconnected(lastError)
            await onChange()
            if reachedLive { attempt = 0 } // a working connection dropped: start the backoff over
            attempt += 1
            let base = min(60.0, pow(2.0, Double(min(attempt, 6))))
            try? await Task.sleep(nanoseconds: UInt64((base * Double.random(in: 0.5...1.0)) * 1e9))
        }
    }

    private func serve() async throws {
        connection = .connecting
        let token = try await session.token()
        let ws = URLSession.shared.webSocketTask(with: api.syncURL)
        task = ws
        inFlight.removeAll()
        ws.resume()
        defer { ws.cancel(with: .goingAway, reason: nil) }
        try await send(["type": "auth", "token": token])
        scheduleReauth()

        connection = .catchingUp
        await onChange()
        while !Task.isCancelled {
            let msg = try await receive(ws)
            guard let type = msg["type"] as? String else { continue }
            switch type {
            case "hello":
                // Pull only after hello: a new log ID resets the cursor to 0 first.
                try await engine.hello(logId: msg["logId"] as? String ?? "", headSeq: msg["headSeq"] as? Int ?? 0)
                try await engine.save()
                try await send(["type": "pull", "after": await engine.cursor])
            case "blobs":
                let live = (msg["live"] as? Bool) == true
                // The server sends live blobs only after `caughtUp`; one before it is left to the pull.
                if live && connection != .live { continue }
                let data = try JSONSerialization.data(withJSONObject: msg["blobs"] ?? [])
                for blob in try JSONDecoder().decode([ServerBlob].self, from: data) { try await engine.apply(blob, live: live) }
                try await engine.save()
                if live { await onChange() } else if connection == .catchingUp {
                    try await send(["type": "pull", "after": await engine.cursor])
                }
            case "caughtUp":
                if connection == .catchingUp {
                    await engine.caughtUp(seq: msg["seq"] as? Int ?? 0)
                    try await engine.save()
                    connection = .live
                    reachedLive = true
                    lastError = nil
                    await onChange()
                    await flush()
                }
            case "ack":
                if let id = msg["clientId"] as? String, let seq = msg["seq"] as? Int {
                    inFlight.remove(id)
                    try await engine.acked(clientId: id, seq: seq)
                    try await engine.save()
                    await onChange()
                    await flush() // a compaction snapshot may have been queued
                }
            case "error":
                let code = msg["code"] as? String ?? "error"
                lastError = "\(code): \(msg["message"] as? String ?? "")"
                if let id = msg["clientId"] as? String { inFlight.remove(id) }
                // Keep the blob in the outbox and try again later. Rate and quota limits hold every
                // push; anything else (epoch, size) holds just this blob.
                switch code {
                case "rate_limited": retryAfter = Date().addingTimeInterval(10)
                case "quota_exceeded": retryAfter = Date().addingTimeInterval(300)
                default:
                    if let id = msg["clientId"] as? String { itemRetryAfter[id] = Date().addingTimeInterval(300) }
                    else { retryAfter = Date().addingTimeInterval(300) }
                }
                await onChange()
            case "revoked":
                lastError = "This Mac was signed out from another device."
            default:
                break
            }
        }
    }

    private func flush() async {
        let now = Date()
        if let retryAfter, retryAfter > now { return }
        retryAfter = nil
        itemRetryAfter = itemRetryAfter.filter { $0.value > now }
        for item in await engine.pending where !inFlight.contains(item.clientId) && itemRetryAfter[item.clientId] == nil {
            var msg: [String: Any] = ["type": "push", "clientId": item.clientId, "docId": item.docId, "kind": item.kind.rawValue, "epoch": item.epoch, "ciphertext": item.ciphertext]
            if let covers = item.coversSeq { msg["coversSeq"] = covers }
            do {
                try await send(msg)
                inFlight.insert(item.clientId)
            } catch {
                return
            }
        }
    }

    /// Re-authenticates the open socket before the access token expires.
    private func scheduleReauth() {
        reauth?.cancel()
        reauth = Task { [weak self] in
            guard let self else { return }
            while !Task.isCancelled {
                let wait = max(30, await self.session.expiry.timeIntervalSinceNow - 90)
                try? await Task.sleep(nanoseconds: UInt64(wait * 1e9))
                if Task.isCancelled { return }
                guard let token = try? await self.session.refresh() else { await self.reconnect(); return }
                try? await self.send(["type": "auth", "token": token])
            }
        }
    }

    // MARK: Socket I/O

    private func send(_ obj: [String: Any]) async throws {
        guard let task else { throw APIError.network("not connected") }
        let data = try JSONSerialization.data(withJSONObject: obj)
        try await task.send(.string(String(decoding: data, as: UTF8.self)))
    }

    private func receive(_ ws: URLSessionWebSocketTask) async throws -> [String: Any] {
        do {
            let message = try await ws.receive()
            let data: Data
            switch message {
            case let .string(s): data = Data(s.utf8)
            case let .data(d): data = d
            @unknown default: return [:]
            }
            return (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        } catch {
            if ws.closeCode.rawValue == 4001 {
                // Token expired or device revoked: try a refresh before reconnecting.
                _ = try await session.refresh()
            }
            throw APIError.network("socket closed (\(ws.closeCode.rawValue))")
        }
    }
}
