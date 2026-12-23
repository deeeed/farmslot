import CoreGraphics
import Darwin
import Foundation

func runSnapshot(_ config: Config, session: SessionIO) async throws {
    guard let outputPath = config.outputPath else {
        throw CaptureError.targetRequired("snapshot requires --output PATH")
    }
    let outputURL = try session.authorizedOutputURL(for: outputPath)
    let target = try await resolveSnapshotTarget(config, session: session)
    let capture = try await captureWindow(target.windowID, to: outputURL, session: session)
    if !capture.stderr.isEmpty {
        session.writeStderr(capture.stderr)
    }

    let size = fileSize(outputURL.path)
    guard capture.status == 0, size > 0 else {
        throw CaptureError.snapshotFailed("snapshot failed with status \(capture.status)")
    }
    session.emitJSONObject(snapshotObject(target, output: outputPath, bytes: size))
}

/// Captures into a new file beside the destination and renames it, so an image left at `output` by
/// an earlier request can never be reported as this one's.
func stagedSnapshotObject(
    _ config: Config,
    session: SessionIO,
    timeoutSeconds: Double
) async throws -> [String: Any] {
    guard let outputPath = config.outputPath else {
        throw CaptureError.targetRequired("snapshot requires output")
    }
    let outputURL = try session.authorizedOutputURL(for: outputPath)
    let target = try await resolveSnapshotTarget(config, session: session)
    try Task.checkCancellation()

    // Not a dotfile: `screencapture` refuses hidden names, and still exits 0.
    let stagedURL = outputURL.deletingLastPathComponent()
        .appendingPathComponent("capture-helper-\(UUID().uuidString).partial")
    defer { unlink(stagedURL.path) }

    let capture = try await captureWindow(target.windowID, to: stagedURL, session: session, timeoutSeconds: timeoutSeconds)
    let size = fileSize(stagedURL.path)
    guard capture.status == 0, size > 0 else {
        let detail = String(decoding: capture.stderr.prefix(1024), as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        throw CaptureError.snapshotFailed(
            "snapshot failed with status \(capture.status)" + (detail.isEmpty ? "" : ": \(detail)")
        )
    }
    try Task.checkCancellation()
    guard rename(stagedURL.path, outputURL.path) == 0 else {
        throw CaptureError.snapshotFailed("cannot write \(outputPath): \(String(cString: strerror(errno)))")
    }
    return snapshotObject(target, output: outputPath, bytes: size)
}

private struct SnapshotTarget {
    let windowID: CGWindowID
    let selector: String
    let selected: [String: Any]
}

private func resolveSnapshotTarget(_ config: Config, session: SessionIO) async throws -> SnapshotTarget {
    #if DEBUG
    if let simulated = try simulatedResolution(config, environment: session.environment) {
        return SnapshotTarget(
            windowID: CGWindowID(simulated.selected["id"] as? Int ?? 0),
            selector: simulated.selector,
            selected: simulated.selected
        )
    }
    #endif
    let resolved = try await resolveTarget(config)
    return SnapshotTarget(
        windowID: resolved.window.windowID,
        selector: resolved.selector,
        selected: resolved.selectedObject
    )
}

private func snapshotObject(_ target: SnapshotTarget, output: String, bytes: Int) -> [String: Any] {
    ["type": "snapshot", "output": output, "bytes": bytes, "selector": target.selector, "selected": target.selected]
}

private func fileSize(_ path: String) -> Int {
    (try? FileManager.default.attributesOfItem(atPath: path)[.size] as? NSNumber)?.intValue ?? 0
}

private func captureWindow(
    _ windowID: CGWindowID,
    to url: URL,
    session: SessionIO,
    timeoutSeconds: Double? = nil
) async throws -> (status: Int32, stderr: Data) {
    let fileManager = FileManager.default
    let outputDir = url.deletingLastPathComponent().path
    if !fileManager.fileExists(atPath: outputDir) {
        try fileManager.createDirectory(atPath: outputDir, withIntermediateDirectories: true)
    }

    var screencapture = "/usr/sbin/screencapture"
    #if DEBUG
    screencapture = session.environment["CAPTURE_HELPER_TEST_SCREENCAPTURE_PATH"] ?? screencapture
    #endif
    guard fileManager.isExecutableFile(atPath: screencapture) else {
        throw CaptureError.dependencyMissing("\(screencapture) not found")
    }

    let child = CaptureChild(executable: screencapture, arguments: ["-x", "-l\(windowID)", url.path])
    return try await child.run(timeoutSeconds: timeoutSeconds)
}

/// One `screencapture` process, killed when its request is cancelled or times out so it cannot
/// outlive the session that asked for it.
private final class CaptureChild: @unchecked Sendable {
    private let process = Process()
    private let stderrPipe = Pipe()
    private let lock = NSLock()
    private var launched = false
    private var cancelled = false
    private var timedOut = false

    init(executable: String, arguments: [String]) {
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments
        process.standardError = stderrPipe
    }

    func run(timeoutSeconds: Double?) async throws -> (status: Int32, stderr: Data) {
        let stderr = try StderrDrain(stderrPipe.fileHandleForReading)
        defer { stderr.close() }
        let timeout = DispatchWorkItem { [weak self] in self?.stop(timedOut: true) }
        if let timeoutSeconds {
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + timeoutSeconds, execute: timeout)
        }
        defer { timeout.cancel() }

        let status: Int32 = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                process.terminationHandler = { continuation.resume(returning: $0.terminationStatus) }
                do {
                    try launch()
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        } onCancel: {
            stop(timedOut: false)
        }

        try Task.checkCancellation()
        if lock.withLock({ timedOut }) {
            throw CaptureError.snapshotFailed("screencapture timed out after \(Int(timeoutSeconds ?? 0))s")
        }
        return (status, stderr.close())
    }

    private func launch() throws {
        try lock.withLock {
            if cancelled { throw CancellationError() }
            if timedOut { throw CaptureError.snapshotFailed("screencapture did not start in time") }
            try process.run()
            launched = true
        }
    }

    private func stop(timedOut byTimeout: Bool) {
        lock.withLock {
            if byTimeout { timedOut = true } else { cancelled = true }
            if launched && process.isRunning { kill(process.processIdentifier, SIGKILL) }
        }
    }
}

/// Empties a child's stderr while it runs, so a chatty child cannot block on a full pipe. Keeps the
/// first 64 KiB. Never waits for EOF, which a grandchild holding the pipe could withhold.
private final class StderrDrain: @unchecked Sendable {
    private static let maxKeptBytes = 64 * 1024
    private let fd: Int32
    private let source: DispatchSourceRead
    private let lock = NSLock()
    private var kept = Data()
    private var closed = false

    init(_ handle: FileHandle) throws {
        let fd = fcntl(handle.fileDescriptor, F_DUPFD_CLOEXEC, 0)
        guard fd >= 0 else {
            throw CaptureError.snapshotFailed("cannot read screencapture stderr: \(String(cString: strerror(errno)))")
        }
        do {
            let flags = fcntl(fd, F_GETFL)
            guard flags >= 0, fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0 else {
                throw CaptureError.snapshotFailed("cannot read screencapture stderr: \(String(cString: strerror(errno)))")
            }
            try handle.close()
        } catch {
            Darwin.close(fd)
            throw error
        }
        self.fd = fd
        source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .global(qos: .utility))
        source.setEventHandler { [weak self] in self?.lock.withLock { self?.readLocked() } }
        source.setCancelHandler { Darwin.close(fd) }
        source.resume()
    }

    @discardableResult
    func close() -> Data {
        lock.withLock {
            if !closed {
                readLocked()
                closed = true
                source.cancel()
            }
            return kept
        }
    }

    private func readLocked() {
        var buffer = [UInt8](repeating: 0, count: 16 * 1024)
        while !closed {
            let count = Darwin.read(fd, &buffer, buffer.count)
            if count < 0 && errno == EINTR { continue }
            guard count > 0 else {
                // EOF stays readable: stop the source instead of spinning on it.
                if count == 0 {
                    closed = true
                    source.cancel()
                }
                return
            }
            kept.append(contentsOf: buffer.prefix(min(count, Self.maxKeptBytes - kept.count)))
        }
    }
}
