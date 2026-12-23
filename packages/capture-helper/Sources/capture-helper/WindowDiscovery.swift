import Foundation
import ScreenCaptureKit
import CoreGraphics

enum CaptureError: Error, CustomStringConvertible {
    case captureBusy(String)
    case windowNotFound(String)
    case setupFailed(String)
    case targetRequired(String)
    case dependencyMissing(String)
    case recordFailed(String)
    case snapshotFailed(String)
    case windowServerUnavailable(String)
    case encoderSetupFailed(String)
    case outputNotAllowed(String)

    var description: String {
        switch self {
        case .captureBusy(let message): return message
        case .windowNotFound(let message): return message
        case .setupFailed(let message): return message
        case .targetRequired(let message): return message
        case .dependencyMissing(let message): return message
        case .recordFailed(let message): return message
        case .snapshotFailed(let message): return message
        case .windowServerUnavailable(let message): return message
        case .encoderSetupFailed(let message): return message
        case .outputNotAllowed(let message): return message
        }
    }
}

let defaultWindowDiscoveryTimeoutSeconds: Double = 10.0

private struct UncheckedSendableBox<Value>: @unchecked Sendable {
    let value: Value
    init(_ value: Value) { self.value = value }
}

/// Returns true when the current process is attached to an active macOS Aqua / WindowServer GUI session.
func hasWindowServerSession(
    environment: [String: String] = ProcessInfo.processInfo.environment
) -> Bool {
    if environment["CAPTURE_HELPER_TEST_NO_WINDOW_SERVER"] == "1" {
        return false
    }
    return CGSessionCopyCurrentDictionary() != nil
}

/// Returns true when this process is allowed to start/host a capture-helper broker daemon.
/// Headless/SSH/non-Aqua processes refuse to spawn a host broker unless explicitly opted in
/// via `CAPTURE_HELPER_ALLOW_HEADLESS_BROKER=1` (for CI transport tests).
func canHostBrokerSession(
    environment: [String: String] = ProcessInfo.processInfo.environment
) -> Bool {
    if hasWindowServerSession(environment: environment) {
        return true
    }
    guard let raw = environment["CAPTURE_HELPER_ALLOW_HEADLESS_BROKER"]?.lowercased() else {
        return false
    }
    return raw == "1" || raw == "true" || raw == "yes"
}

func windowDiscoveryTimeoutSeconds(
    environment: [String: String] = ProcessInfo.processInfo.environment
) -> Double {
    if let raw = environment["CAPTURE_HELPER_DISCOVERY_TIMEOUT_SECONDS"],
       let value = Double(raw),
       value.isFinite,
       value > 0 {
        return value
    }
    return defaultWindowDiscoveryTimeoutSeconds
}

private final class AsyncTimeoutResumeState: @unchecked Sendable {
    private let lock = NSLock()
    private var resumed = false
    private var timer: DispatchSourceTimer?

    func setTimer(_ timer: DispatchSourceTimer) {
        lock.lock()
        if resumed {
            lock.unlock()
            timer.cancel()
            return
        }
        self.timer = timer
        lock.unlock()
    }

    func claimResume() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if resumed { return false }
        resumed = true
        timer?.cancel()
        timer = nil
        return true
    }
}

func withAsyncTimeout<T: Sendable>(
    seconds: Double,
    timeoutError: @escaping @Sendable () -> Error,
    operation: @escaping @Sendable () async throws -> T
) async throws -> T {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<T, Error>) in
        let state = AsyncTimeoutResumeState()
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInitiated))
        timer.schedule(deadline: .now() + seconds)
        timer.setEventHandler {
            if state.claimResume() {
                continuation.resume(throwing: timeoutError())
            }
        }
        state.setTimer(timer)
        timer.resume()

        Task.detached(priority: .userInitiated) {
            do {
                let value = try await operation()
                if state.claimResume() {
                    continuation.resume(returning: value)
                }
            } catch {
                if state.claimResume() {
                    continuation.resume(throwing: error)
                }
            }
        }
    }
}

private func formatTimeoutSeconds(_ seconds: Double) -> String {
    if seconds.rounded() == seconds {
        return String(Int(seconds))
    }
    return String(format: "%.2g", seconds)
}

func loadWindows(onScreenOnly: Bool) async throws -> [SCWindow] {
    guard hasWindowServerSession() else {
        throw CaptureError.windowServerUnavailable(
            "WindowServer / GUI session is unavailable; ScreenCaptureKit requires an active macOS GUI session"
        )
    }
    let timeoutSeconds = windowDiscoveryTimeoutSeconds()
    let box: UncheckedSendableBox<[SCWindow]> = try await withAsyncTimeout(
        seconds: timeoutSeconds,
        timeoutError: {
            CaptureError.windowServerUnavailable(
                "ScreenCaptureKit window enumeration timed out after \(formatTimeoutSeconds(timeoutSeconds))s (WindowServer or replayd may be unavailable or screen locked)"
            )
        },
        operation: {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: onScreenOnly)
            let filtered = content.windows.filter { window in
                window.frame.width > 0 && window.frame.height > 0
            }
            return UncheckedSendableBox(filtered)
        }
    )
    return box.value
}

func windowObject(_ window: SCWindow, onScreenIds: Set<CGWindowID>) -> [String: Any] {
    [
        "id": Int(window.windowID),
        "title": window.title ?? "",
        "app": window.owningApplication?.applicationName ?? "",
        "pid": Int(window.owningApplication?.processID ?? 0),
        "width": Int(window.frame.width),
        "height": Int(window.frame.height),
        "x": Int(window.frame.origin.x),
        "y": Int(window.frame.origin.y),
        "layer": Int(window.windowLayer),
        "onScreen": onScreenIds.contains(window.windowID)
    ]
}

func allWindowObjects(session: SessionIO) async throws -> [[String: Any]] {
    #if DEBUG
    if let simulated = try simulatedWindowObjects(environment: session.environment) { return simulated }
    #endif
    let onScreenWindows = try await loadWindows(onScreenOnly: true)
    let onScreenIds = Set(onScreenWindows.map(\.windowID))
    let allWindows = try await loadWindows(onScreenOnly: false)
    return allWindows.map { windowObject($0, onScreenIds: onScreenIds) }
}

func listAllWindows(config: Config, session: SessionIO) async throws {
    let windows = filterWindowObjects(try await allWindowObjects(session: session), config: config)
    if !config.json {
        printWindowTable(windows, config: config, session: session)
    } else if config.legacyJsonLines {
        for window in windows {
            session.emitJSONLine(window)
        }
    } else {
        session.emitJSONObject(windowListObject(windows))
    }
}

func windowListObject(_ config: Config, session: SessionIO) async throws -> [String: Any] {
    windowListObject(filterWindowObjects(try await allWindowObjects(session: session), config: config))
}

private func windowListObject(_ windows: [[String: Any]]) -> [String: Any] {
    ["type": "windows", "windows": windows, "count": windows.count]
}

func filterWindowObjects(_ windows: [[String: Any]], config: Config) -> [[String: Any]] {
    windows.filter { window in
        if config.listOnScreenOnly && (window["onScreen"] as? Bool) != true {
            return false
        }
        if config.listCapturableOnly && !isLikelyCapturable(window) {
            return false
        }
        if let appName = config.initialAppName, (window["app"] as? String) != appName {
            return false
        }
        if !config.initialNames.isEmpty {
            let title = window["title"] as? String ?? ""
            if !config.initialNames.contains(where: { title.localizedCaseInsensitiveContains($0) }) {
                return false
            }
        }
        return true
    }
}

func isLikelyCapturable(_ window: [String: Any]) -> Bool {
    let width = window["width"] as? Int ?? 0
    let height = window["height"] as? Int ?? 0
    let layer = window["layer"] as? Int ?? Int.max
    let ratio = Double(width) / Double(max(height, 1))
    return width > 100 && height > 100 && layer == 0 && ratio < 10
}

func printWindowTable(_ windows: [[String: Any]], config: Config, session: SessionIO) {
    let capturable = windows.filter { window in
        isLikelyCapturable(window)
    }.sorted { lhs, rhs in
        let lhsOnScreen = lhs["onScreen"] as? Bool ?? false
        let rhsOnScreen = rhs["onScreen"] as? Bool ?? false
        if lhsOnScreen != rhsOnScreen { return lhsOnScreen && !rhsOnScreen }
        let lhsArea = (lhs["width"] as? Int ?? 0) * (lhs["height"] as? Int ?? 0)
        let rhsArea = (rhs["width"] as? Int ?? 0) * (rhs["height"] as? Int ?? 0)
        return lhsArea > rhsArea
    }

    session.writeString("capture-helper windows: \(windows.count) total, \(capturable.count) likely capturable\n")
    session.writeString("ID        PID       SCREEN  SIZE        APP                         TITLE\n")
    session.writeString("--------  --------  ------  ----------  --------------------------  ------------------------------\n")

    for window in capturable.prefix(80) {
        let id = "\(window["id"] as? Int ?? 0)"
        let pid = "\(window["pid"] as? Int ?? 0)"
        let screen = (window["onScreen"] as? Bool ?? false) ? "yes" : "no"
        let width = window["width"] as? Int ?? 0
        let height = window["height"] as? Int ?? 0
        let size = "\(width)x\(height)"
        let app = truncate(window["app"] as? String ?? "", to: 26)
        let title = truncate(window["title"] as? String ?? "", to: 60)
        session.writeString("\(pad(id, 8))  \(pad(pid, 8))  \(pad(screen, 6))  \(pad(size, 10))  \(pad(app, 26))  \(title)\n")
    }

    if capturable.count > 80 {
        session.writeString("… \(capturable.count - 80) more likely capturable windows omitted; use --json for complete output.\n")
    }
    if config.listAll {
        session.writeString("\nShowing all matching windows, including offscreen/non-capturable entries. Human default hides those.\n")
    }
    session.writeString("\nTips: capture-helper record --window-id <ID> --duration 5 -o evidence.mp4 --open\n")
    session.writeString("      capture-helper list --all --human to debug offscreen/system windows.\n")
    session.writeString("      capture-helper --help for all commands and selectors.\n")
}

func pad(_ value: String, _ width: Int) -> String {
    if value.count >= width { return value }
    return value + String(repeating: " ", count: width - value.count)
}

func truncate(_ value: String, to maxLength: Int) -> String {
    if value.count <= maxLength { return value }
    return String(value.prefix(maxLength - 1)) + "…"
}

func filteredWindows(_ windows: [SCWindow], appName: String?, titleSubstring: String) -> [SCWindow] {
    windows.filter { window in
        guard let title = window.title, title.contains(titleSubstring) else { return false }
        if let appName {
            return window.owningApplication?.applicationName == appName
        }
        return true
    }.sorted { a, b in
        (a.frame.width * a.frame.height) > (b.frame.width * b.frame.height)
    }
}

func availableTitles(_ windows: [SCWindow], appName: String?) -> String {
    let scoped = windows.filter { window in
        guard let title = window.title, !title.isEmpty else { return false }
        if let appName {
            return window.owningApplication?.applicationName == appName
        }
        return true
    }
    let names = scoped.map { $0.title ?? "" }
    return names.isEmpty ? "" : names.joined(separator: ", ")
}

func findWindowByName(_ name: String, appName: String? = nil) async throws -> SCWindow {
    var config = Config()
    config.initialNames = [name]
    config.initialAppName = appName
    return try await resolveTarget(config).window
}

func findWindowByPid(_ pid: pid_t) async throws -> SCWindow {
    var config = Config()
    config.initialPid = pid
    return try await resolveTarget(config).window
}

func findWindowById(_ id: UInt32) async throws -> SCWindow {
    var config = Config()
    config.initialWindowId = id
    return try await resolveTarget(config).window
}
