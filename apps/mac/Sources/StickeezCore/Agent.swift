import AppKit
import Foundation
import StickiesBridge

/// What `stickeez status --json` prints. Written by the running agent; never contains secrets.
public struct AgentStatus: Codable, Equatable, Sendable {
    public var version: String
    public var pid: Int32
    public var updatedAt: Date
    public var server: String?
    public var username: String?
    public var deviceId: String?
    public var state: String          // "live", "catchingUp", "offline", "paused", "signedOut", "needsPermissions", "notSetUp", "locked"
    public var detail: String?
    public var notes: Int
    public var outbox: Int
    public var lastPushedAt: Date?
    public var lastPulledAt: Date?
    public var lastScanAt: Date?
    public var pendingBulkDeletion: Int
    public var recoveryKeyUnsaved: Bool
    public var permissions: PermissionDoctor.Report?

    public static func read(_ paths: Paths) -> AgentStatus? { try? readJSON(AgentStatus.self, from: paths.status) }
}

/// The running agent: Stickies → engine → server, kept going across sleep, network changes and
/// restarts (plan §4.1).
public actor Agent {
    public static let version = "0.1.0"

    let paths: Paths
    let config: AgentConfig
    let reader: StickiesReader
    let engine: SyncEngine
    let session: Session
    let client: SyncClient
    private let api: API
    private let accountKey: Data
    private var watcher: StickiesWatcher?
    private var scanTask: Task<Void, Never>?
    private var rescanRequested = false
    private var pausedUntil: Date?
    private var lastScanAt: Date?
    private var lastSummary: IngestSummary?
    private var permissions: PermissionDoctor.Report?
    private var observers: [NSObjectProtocol] = []
    private var permissionRecheck: Task<Void, Never>?
    /// Whether the last scan ran without the index (a Mac that joined an existing account waits for it).
    private var waitingForIndex = false
    public nonisolated let statusChanged: @Sendable (AgentStatus) -> Void

    public init(paths: Paths, config: AgentConfig, secrets: SecretStore, reader: StickiesReader = StickiesReader(),
                statusChanged: @escaping @Sendable (AgentStatus) -> Void = { _ in }) throws {
        guard let ak = try secrets.get(.accountKey) else { throw StoreError.notInitialized }
        self.paths = paths
        self.config = config
        self.reader = reader
        self.statusChanged = statusChanged
        let api = API(base: config.serverURL)
        let session = Session(api: api, secrets: secrets)
        let engine = try SyncEngine(paths: paths, userId: config.userId, deviceId: config.deviceId, epoch: config.keyEpoch, accountKey: ak)
        self.session = session
        self.engine = engine
        self.api = api
        self.accountKey = ak
        self.client = SyncClient(api: api, session: session, engine: engine)
    }

    public func start() async {
        await client.setOnChange { [weak self] in await self?.syncChanged() }
        await client.start()
        observeSystem()
        requestScan() // starts the watcher once Stickies is readable
    }

    public func stop() async {
        permissionRecheck?.cancel()
        watcher?.stop()
        await client.stop()
        try? await engine.save()
        for o in observers { NSWorkspace.shared.notificationCenter.removeObserver(o) }
    }

    // MARK: Scanning

    /// Coalesces scan requests: at most one scan runs, and one more follows if requested meanwhile.
    public func requestScan() {
        if scanTask != nil { rescanRequested = true; return }
        scanTask = Task { await self.runScans() }
    }

    private func runScans() async {
        repeat {
            rescanRequested = false
            await scanOnce()
        } while rescanRequested
        scanTask = nil
    }

    /// Something arrived from the server. If it brought the index this Mac was waiting for, the
    /// notes already in Stickies can now be added.
    private func syncChanged() async {
        if waitingForIndex, await engine.hasIndex { requestScan() }
        await publish()
    }

    private func scanOnce() async {
        if let pausedUntil, pausedUntil > Date() { await publish(); return }
        permissions = PermissionDoctor.check(directory: reader.directory)
        guard permissions?.stickiesData == .ok else {
            // Access may be granted at any time in System Settings; nothing else would notice.
            schedulePermissionRecheck()
            await publish()
            return
        }
        startWatcher()
        waitingForIndex = !(await engine.hasIndex)
        guard !waitingForIndex else { await publish(); return } // wait for the index from the server
        let reader = self.reader
        do {
            let (notes, failures) = try await Task.detached { try reader.scan() }.value
            Backups.snapshotIfDue(paths: paths, stickies: reader.directory)
            lastSummary = try await engine.ingest(notes, unreadable: Array(failures.keys))
            try await engine.queueOutgoing()
            try await engine.save()
            lastScanAt = Date()
            await client.kick()
        } catch {
            lastSummary = nil
        }
        await publish()
    }

    private func startWatcher() {
        guard watcher == nil else { return }
        let watcher = StickiesWatcher(directory: reader.directory) { [weak self] in
            Task { await self?.requestScan() }
        }
        watcher.start()
        self.watcher = watcher
    }

    private func schedulePermissionRecheck() {
        guard permissionRecheck == nil else { return }
        permissionRecheck = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 15_000_000_000)
            await self?.permissionRecheckFired()
        }
    }

    private func permissionRecheckFired() {
        permissionRecheck = nil
        requestScan()
    }

    /// Starts pairing a phone with this account. Uses the agent's own session: a second one would
    /// rotate the same refresh token, which the server treats as theft.
    public func startPairing() async throws -> PhonePairing {
        try await PhonePairing.start(api: api, session: session, userId: config.userId, epoch: config.keyEpoch, accountKey: accountKey)
    }

    public func confirmBulkDeletion() async throws {
        let reader = self.reader
        let present = Set(try await Task.detached { try reader.noteUUIDs() }.value)
        try await engine.confirmPendingDeletion(present: present)
        try await engine.queueOutgoing()
        try await engine.save()
        await client.kick()
        await publish()
    }

    // MARK: Pause, sleep and network

    public func pause(until date: Date?) async {
        pausedUntil = date
        if date == nil { requestScan() }
        await publish()
    }

    private func observeSystem() {
        let nc = NSWorkspace.shared.notificationCenter
        observers.append(nc.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: nil) { [weak self] _ in
            // FSEvents may have coalesced or dropped events while asleep: reconnect and rescan.
            Task {
                await self?.client.reconnect()
                await self?.requestScan()
            }
        })
    }

    // MARK: Status

    public func status() async -> AgentStatus {
        let s = await engine.status
        let connection = await client.connection
        var state: String
        var detail: String? = await client.lastError
        switch connection {
        case .live: state = "live"
        case .catchingUp, .connecting: state = "catchingUp"
        case let .disconnected(e): state = "offline"; detail = e ?? detail
        case let .signedOut(e): state = "signedOut"; detail = e
        }
        if permissions?.stickiesData != .ok && permissions != nil { state = "needsPermissions"; detail = permissions?.fix }
        if let pausedUntil, pausedUntil > Date() { state = "paused" }
        return AgentStatus(
            version: Self.version, pid: ProcessInfo.processInfo.processIdentifier, updatedAt: Date(),
            server: config.serverURL.absoluteString, username: config.username, deviceId: config.deviceId,
            state: state, detail: detail, notes: s.notes, outbox: s.outbox,
            lastPushedAt: s.lastPushedAt, lastPulledAt: s.lastPulledAt, lastScanAt: lastScanAt,
            pendingBulkDeletion: s.pendingDeletion, recoveryKeyUnsaved: config.recoveryKeyUnsaved, permissions: permissions)
    }

    public func publish() async {
        let s = await status()
        try? writeJSON(s, to: paths.status)
        statusChanged(s)
    }
}
