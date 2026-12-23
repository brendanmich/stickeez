// Carrying edits from other devices into Stickies (plan §4.4, ADR 0002): files while Stickies is
// closed, text through Accessibility while it runs, and everything else waits for it to close.
import AppKit
import Foundation
import StickiesBridge

public struct WriteBack: Sendable {
    /// Why an edit waits for Stickies to close, for the menu.
    public enum WaitReason: String, Codable, Sendable, Comparable {
        /// Formatting can't be typed in, only written to the file.
        case formatting
        /// Typing text into an open Stickies needs Accessibility.
        case accessibility
        /// The note's window couldn't be found in Stickies.
        case window

        public static func < (a: Self, b: Self) -> Bool { a.rawValue < b.rawValue }
    }

    public struct Result: Equatable, Sendable {
        public var written = 0
        /// Edits that need Stickies closed (formatting, or text without Accessibility).
        public var waiting = 0
        public var reasons: Set<WaitReason> = []
        /// Edits that will be tried again shortly (the user is typing in that note, or it has
        /// unsaved changes).
        public var deferred = 0
        public var failed = 0
        /// Typed into Stickies, which hasn't saved it yet.
        public var unconfirmed = 0
        /// A file changed since the last scan: scan before writing it.
        public var needsScan = false
    }

    let reader: StickiesReader
    let app: StickiesApp
    let files: StickiesFileWriter
    let paths: Paths

    public init(reader: StickiesReader, paths: Paths) {
        self.reader = reader
        self.paths = paths
        self.app = stickiesApp(for: reader.directory)
        self.files = StickiesFileWriter(directory: reader.directory, app: app)
    }

    /// The developer "Dry run" switch (plan §4.5): log what would be written, write nothing.
    public static func isDryRun(_ paths: Paths) -> Bool {
        FileManager.default.fileExists(atPath: paths.dryRunFlag.path)
    }

    public func run(engine: SyncEngine) async throws -> Result {
        var result = Result()
        let plans = try await engine.pendingWrites()
        guard !plans.isEmpty else { return result }
        if Self.isDryRun(paths) {
            for p in plans { log("dry run: would write \(short(p.uuid)) (\(p.textChanged ? "text" : "formatting"))") }
            result.waiting = plans.count
            return result
        }
        for plan in plans {
            if app.isRunning {
                await writeWhileRunning(plan, engine: engine, into: &result)
            } else {
                await writeFile(plan, engine: engine, into: &result)
            }
        }
        try await engine.save()
        result.unconfirmed = await engine.unconfirmedWrites
        return result
    }

    private func writeFile(_ plan: WritePlan, engine: SyncEngine, into result: inout Result) async {
        do {
            // Only over the version the bridge last read: anything newer is the user's, unmerged.
            guard try reader.read(uuid: plan.uuid).contentHash == plan.snapshotHash else {
                result.needsScan = true
                return
            }
            let current = try files.read(uuid: plan.uuid)
            let patched = StickiesPatch.apply(to: current.text, target: plan.target, formatting: true)
            try files.write(uuid: plan.uuid, patched, documentAttributes: current.documentAttributes)
            let back = try reader.read(uuid: plan.uuid)
            await engine.wrote(plan, base: FileBase(content: NoteMapper.content(from: back.text)), snapshotHash: back.contentHash)
            // Right away: if the agent stopped before saving, the file would read as a Mac edit.
            try? await engine.save()
            result.written += 1
            log("wrote \(short(plan.uuid)) to its file")
        } catch WriteError.stickiesRunning {
            // It opened just now: try again shortly, as an edit into the open Stickies.
            result.deferred += 1
        } catch WriteError.hasAttachments {
            result.failed += 1
            log("skipped \(short(plan.uuid)): it has attachments")
        } catch {
            result.failed += 1
            log("couldn't write \(short(plan.uuid)): \(type(of: error))")
        }
    }

    private func writeWhileRunning(_ plan: WritePlan, engine: SyncEngine, into result: inout Result) async {
        guard plan.textChanged else { waitForClose(plan, .formatting, into: &result); return }
        guard app.isReal else { waitForClose(plan, nil, into: &result); return }
        let outcome = StickiesAccessibility().replaceText(
            uuid: plan.uuid, frame: plan.window, current: plan.base.content.text, target: plan.target.text)
        switch outcome {
        case .written:
            // Stickies saves it shortly; that save comes back through the bridge as no change.
            let expected = plan.base.afterTextEdit(to: plan.target.text)
            await engine.wrote(plan, base: expected, snapshotHash: nil)
            try? await engine.save()
            result.written += 1
            log("typed into \(short(plan.uuid)) in Stickies")
        case let .deferred(why):
            switch why {
            case "no Accessibility permission": waitForClose(plan, .accessibility, into: &result)
            case "window not found": waitForClose(plan, .window, into: &result)
            default: result.deferred += 1
            }
        case let .failed(why):
            result.failed += 1
            log("couldn't type into \(short(plan.uuid)): \(why)")
        }
    }

    /// The edit can only be written with Stickies closed. Unless it never can be: a note with
    /// attachments isn't written at all, so nothing should wait (or quit Stickies) for it.
    private func waitForClose(_ plan: WritePlan, _ reason: WaitReason?, into result: inout Result) {
        if files.hasAttachments(uuid: plan.uuid) {
            result.failed += 1
            log("skipped \(short(plan.uuid)): it has attachments")
        } else {
            result.waiting += 1
            if let reason { result.reasons.insert(reason) }
        }
    }

    /// One line per write in `logs/writes.log`: note IDs and outcomes, never note text.
    func log(_ line: String) {
        let url = paths.logs.appendingPathComponent("writes.log")
        let stamp = ISO8601DateFormatter().string(from: Date())
        let data = Data("\(stamp) \(line)\n".utf8)
        if let h = try? FileHandle(forWritingTo: url) {
            h.seekToEndOfFile()
            h.write(data)
            try? h.close()
        } else {
            try? data.write(to: url)
        }
    }

    private func short(_ uuid: String) -> String { String(uuid.prefix(8)) }
}
