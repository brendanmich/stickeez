import Foundation

/// Copies of the Stickies folder (plan §4.5): one on first run, then at most one a day, keeping
/// the newest 14. Only ever reads the Stickies folder.
public enum Backups {
    public static let keep = 14

    /// Folder names like `2026-12-20T23-45-12Z` (UTC), which also sort by time.
    static let nameFormat: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "yyyy-MM-dd'T'HH-mm-ss'Z'"
        return f
    }()

    public static func snapshotIfDue(paths: Paths, stickies: URL, now: Date = Date()) {
        let fm = FileManager.default
        if let newest = list(paths).last, let date = nameFormat.date(from: newest.lastPathComponent), now.timeIntervalSince(date) < 86_400 {
            return
        }
        let dest = paths.backups.appendingPathComponent(nameFormat.string(from: now))
        do {
            try fm.copyItem(at: stickies, to: dest)
            try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dest.path)
        } catch {
            try? fm.removeItem(at: dest)
            return
        }
        for old in list(paths).dropLast(keep) { try? fm.removeItem(at: old) }
    }

    public static func list(_ paths: Paths) -> [URL] {
        ((try? FileManager.default.contentsOfDirectory(at: paths.backups, includingPropertiesForKeys: nil)) ?? [])
            .filter { nameFormat.date(from: $0.lastPathComponent) != nil }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
    }
}
