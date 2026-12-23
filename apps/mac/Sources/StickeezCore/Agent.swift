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
    /// Edits from other devices waiting for Stickies to close (formatting, or text without
    /// Accessibility). Optional so older status files still load.
    public var waitingForStickies: Int?
    /// Why they wait (WriteBack.WaitReason raw values), for the menu.
    public var waitingReasons: [String]?
    /// The developer "Dry run" switch is on: nothing is written into Stickies.
    public var dryRun: Bool?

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
    let writeBack: WriteBack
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
    private var waitingWrites = 0
    private var waitingReasons: Set<WriteBack.WaitReason> = []
    /// Whether `waitingWrites` was counted in a dry run: after the switch flips, it means nothing
    /// until the next write pass (which a pause, say, can hold off).
    private var waitingCountedInDryRun = false
    private var writeRetry: Task<Void, Never>?
    private var idleCycle: Task<Void, Never>?
    private var cycling = false
    /// After this long without input, Stickies may be quit and relaunched to apply waiting edits
    /// (plan §4.4 B).
    public static let idleBeforeCycle: TimeInterval = 300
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
        self.writeBack = WriteBack(reader: reader, paths: paths)
    }

    public func start() async {
        await client.setOnChange { [weak self] in await self?.syncChanged() }
        await client.start()
        observeSystem()
        requestScan() // starts the watcher once Stickies is readable
    }

    public func stop() async {
        permissionRecheck?.cancel()
        writeRetry?.cancel()
        idleCycle?.cancel()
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

    /// Something arrived from the server: edits to write into Stickies, or the index this Mac was
    /// waiting for (then the notes already in Stickies can be added). A scan does both.
    private func syncChanged() async {
        let ready = await engine.hasIndex
        if !waitingForIndex || ready { requestScan() }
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
        await writeIntoStickies()
        await publish()
    }

    // MARK: Writing into Stickies (plan §4.4)

    private func writeIntoStickies() async {
        guard let r = try? await writeBack.run(engine: engine) else { return }
        waitingWrites = r.waiting
        waitingReasons = r.reasons
        waitingCountedInDryRun = WriteBack.isDryRun(paths)
        if r.needsScan { rescanRequested = true }
        if r.deferred > 0 { retryWrites(after: 2) }
        // Check that Stickies saved what was typed in, or plan it again (SyncEngine.unconfirmedTimeout).
        else if r.unconfirmed > 0 { retryWrites(after: 35) }
        if r.waiting > 0 { watchForIdle() }
    }

    /// Whether a scan now would get as far as writing into Stickies.
    private var canWriteNow: Bool {
        if let pausedUntil, pausedUntil > Date() { return false }
        return permissions?.stickiesData == .ok && !waitingForIndex
    }

    private func retryWrites(after seconds: Double) {
        guard writeRetry == nil else { return }
        writeRetry = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            await self?.retryFired()
        }
    }

    private func retryFired() {
        writeRetry = nil
        requestScan()
    }

    /// While edits wait for Stickies to close, check now and then whether the user has stepped away.
    private func watchForIdle() {
        guard idleCycle == nil, writeBack.app.isReal else { return }
        idleCycle = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 30_000_000_000)
                guard let self, await self.idleCheck() else { break }
            }
            await self?.idleCycleEnded()
        }
    }

    /// Whether to keep watching.
    private func idleCheck() async -> Bool {
        guard waitingWrites > 0 else { return false }
        if canWriteNow, StickiesAccessibility.secondsSinceInput >= Self.idleBeforeCycle, !WriteBack.isDryRun(paths) {
            await applyWaitingNow()
        }
        return waitingWrites > 0
    }

    private func idleCycleEnded() { idleCycle = nil }

    /// Quits Stickies, writes what's waiting, and opens Stickies again in the background (plan
    /// §4.4 B). Quitting saves Stickies' own unsaved changes first; the scan merges them before
    /// anything is written. If Stickies doesn't quit within a few seconds, nothing is written.
    public func applyWaitingNow() async {
        guard !cycling, waitingWrites > 0, canWriteNow, !WriteBack.isDryRun(paths) else { return }
        cycling = true
        defer { cycling = false }
        let app = writeBack.app
        let wasRunning = app.isRunning
        if wasRunning {
            guard await app.quit(timeout: 10) else {
                writeBack.log("Stickies didn't quit; nothing written")
                // It may still quit after all: never leave the user without their notes on screen.
                if !app.isRunning { await app.launchInBackground() }
                return
            }
        }
        requestScan()
        await scanTask?.value
        if wasRunning { await app.launchInBackground() }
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
        let dryRun = WriteBack.isDryRun(paths)
        let waitingKnown = dryRun == waitingCountedInDryRun
        return AgentStatus(
            version: Self.version, pid: ProcessInfo.processInfo.processIdentifier, updatedAt: Date(),
            server: config.serverURL.absoluteString, username: config.username, deviceId: config.deviceId,
            state: state, detail: detail, notes: s.notes, outbox: s.outbox,
            lastPushedAt: s.lastPushedAt, lastPulledAt: s.lastPulledAt, lastScanAt: lastScanAt,
            pendingBulkDeletion: s.pendingDeletion, recoveryKeyUnsaved: config.recoveryKeyUnsaved, permissions: permissions,
            waitingForStickies: waitingKnown ? waitingWrites : nil,
            waitingReasons: !waitingKnown || waitingReasons.isEmpty ? nil : waitingReasons.sorted().map(\.rawValue),
            dryRun: dryRun)
    }

    public func publish() async {
        let s = await status()
        try? writeJSON(s, to: paths.status)
        statusChanged(s)
    }
}
