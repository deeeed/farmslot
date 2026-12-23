import CoreGraphics
import Foundation

/// One recording per window. Streams, snapshots and recordings of other windows are not limited.
enum ActiveRecordingTargets {
    private static let lock = NSLock()
    private static var windows: Set<CGWindowID> = []

    static func reserve(_ window: CGWindowID) throws {
        guard lock.withLock({ windows.insert(window).inserted }) else {
            throw CaptureError.captureBusy("window \(window) is already being recorded; wait for that recording to finish")
        }
    }

    static func release(_ window: CGWindowID) {
        lock.withLock { _ = windows.remove(window) }
    }
}
