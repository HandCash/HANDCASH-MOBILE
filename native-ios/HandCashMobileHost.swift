import Foundation

#if canImport(UIKit)
import UIKit
#endif

/**
 * Thin pure-Rust iOS host foundation for `handcash-mobile-app` (Phase 5 target).
 *
 * Upgrade continuity invariants (AGENTS.md):
 * - Preserves `Application Support/durable` with `isExcludedFromBackup = true`.
 * - Preserves `Application Support/brc39-archive` with `isExcludedFromBackup = true`.
 * - Tracks background suspend timestamps against the BRC-249 `15 s` freshness threshold
 *   so `spendGuard` triggers `ensure_holding_fresh` after gaps > 15 s.
 */
public final class HandCashMobileHost {
    public static let suspendGapThresholdMs: Int64 = 15_000

    public struct MobileDirectories {
        public let userData: URL
        public let durable: URL
        public let brc39Archive: URL
    }

    public let deviceAuth = HandCashDeviceAuth()
    private var lastPausedAtMs: Int64 = 0
    private var pendingSuspendGap: Bool = false
    private let lock = NSLock()

    public init() {}

    public static func prepareDirectories() throws -> MobileDirectories {
        let fm = FileManager.default
        let base = try fm.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        var durable = base.appendingPathComponent("durable", isDirectory: true)
        var archive = base.appendingPathComponent("brc39-archive", isDirectory: true)
        try fm.createDirectory(at: durable, withIntermediateDirectories: true)
        try fm.createDirectory(at: archive, withIntermediateDirectories: true)

        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? durable.setResourceValues(values)
        try? archive.setResourceValues(values)
        return MobileDirectories(userData: base, durable: durable, brc39Archive: archive)
    }

    public func noteDidEnterBackground(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) {
        lock.lock()
        lastPausedAtMs = nowMs
        lock.unlock()
    }

    public func noteDidBecomeActive(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) {
        lock.lock()
        if lastPausedAtMs > 0 && nowMs - lastPausedAtMs > Self.suspendGapThresholdMs {
            pendingSuspendGap = true
        }
        lastPausedAtMs = 0
        lock.unlock()
    }

    public func consumePendingSuspendGap() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        let gap = pendingSuspendGap
        pendingSuspendGap = false
        return gap
    }
}
