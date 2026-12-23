import Darwin
import Foundation

/// Retains process-lifetime DispatchSourceSignal instances in global storage so
/// Swift -O ARC lifetime shortening cannot deallocate them while SIGINT/SIGTERM
/// are set to SIG_IGN.
enum ProcessSignalStore {
    private static let lock = NSLock()
    private static var sources: [DispatchSourceSignal] = []

    static func retain(_ newSources: [DispatchSourceSignal]) {
        lock.withLock {
            sources.append(contentsOf: newSources)
        }
    }
}

enum SignalDisposition: Equatable {
    case graceful
    case ignoreDuplicate
    case forceExit
}

/// Coordinates first-signal graceful shutdown, short-window duplicate debouncing
/// (e.g. a single terminal Ctrl-C delivered to both the Node wrapper and its
/// native child in the same process group, followed immediately by the wrapper
/// forwarding SIGINT again), and deliberate second-signal forced exit.
final class GracefulSignalGate: @unchecked Sendable {
    static let defaultDuplicateDebounceNanoseconds: UInt64 = 500_000_000 // 500ms

    private let lock = NSLock()
    private let duplicateDebounceNanoseconds: UInt64
    private var firstSignalUptimeNanoseconds: UInt64?

    init(duplicateDebounceNanoseconds: UInt64 = GracefulSignalGate.defaultDuplicateDebounceNanoseconds) {
        self.duplicateDebounceNanoseconds = duplicateDebounceNanoseconds
    }

    func receive(nowUptimeNanoseconds: UInt64 = DispatchTime.now().uptimeNanoseconds) -> SignalDisposition {
        lock.withLock {
            guard let first = firstSignalUptimeNanoseconds else {
                firstSignalUptimeNanoseconds = nowUptimeNanoseconds
                return .graceful
            }
            if nowUptimeNanoseconds >= first && (nowUptimeNanoseconds - first) < duplicateDebounceNanoseconds {
                return .ignoreDuplicate
            }
            return .forceExit
        }
    }
}

final class SessionIO: @unchecked Sendable {
    static let maxStdinBufferBytes = 1024 * 1024

    let config: Config
    let cwd: String
    let environment: [String: String]
    let executablePath: String
    let isBrokerSession: Bool
    let brokerInfo: BrokerRuntimeInfo?
    /// Replaces the line buffer below for `serve`, which bounds and answers each line itself.
    let serveInput: ServeInput?

    private let stdoutHandler: (Data) -> Void
    private let stderrHandler: (Data) -> Void
    private var videoFrameHandler: ((Data, UInt8, Bool) -> Void)?

    private let keyframeLock = NSLock()
    private var keyframeRequestHandler: ((UInt8) -> Void)?

    private let stdinLock = NSLock()
    private var stdinBuffer = Data()
    private var stdinLines: [String] = []
    private var queuedStdinBytes = 0
    private var stdinEOF = false
    private var nextWaiterID: UInt64 = 0
    private var stdinWaiters: [(id: UInt64, continuation: CheckedContinuation<String?, Never>)] = []

    private let cancelLock = NSLock()
    private var cancelled = false
    private var cancelHandlers: [() -> Void] = []

    init(
        config: Config,
        cwd: String,
        environment: [String: String],
        executablePath: String,
        isBrokerSession: Bool,
        brokerInfo: BrokerRuntimeInfo? = nil,
        stdoutHandler: @escaping (Data) -> Void,
        stderrHandler: @escaping (Data) -> Void,
        videoFrameHandler: ((Data, UInt8, Bool) -> Void)? = nil
    ) {
        self.videoFrameHandler = videoFrameHandler
        self.config = config
        self.cwd = cwd
        self.environment = environment
        self.executablePath = executablePath
        self.isBrokerSession = isBrokerSession
        self.brokerInfo = brokerInfo
        self.serveInput = config.command == .serve ? ServeInput() : nil
        self.stdoutHandler = stdoutHandler
        self.stderrHandler = stderrHandler
    }

    static func direct(
        config: Config,
        stdoutFD: Int32 = STDOUT_FILENO,
        stderrFD: Int32 = STDERR_FILENO
    ) -> SessionIO {
        final class WeakSessionBox: @unchecked Sendable {
            weak var session: SessionIO?
        }

        let outLock = NSLock()
        let errLock = NSLock()
        let box = WeakSessionBox()
        let session = SessionIO(
            config: config,
            cwd: FileManager.default.currentDirectoryPath,
            environment: ProcessInfo.processInfo.environment,
            executablePath: currentExecutablePath(),
            isBrokerSession: false,
            stdoutHandler: { data in
                let ok = outLock.withLock {
                    writeAllFD(stdoutFD, data: data)
                }
                if !ok {
                    DispatchQueue.global(qos: .userInitiated).async {
                        box.session?.finishStdin()
                        box.session?.cancel()
                    }
                }
            },
            stderrHandler: { data in
                errLock.withLock {
                    _ = writeAllFD(stderrFD, data: data)
                }
            }
        )
        box.session = session
        if config.framed && config.command == .capture {
            // Encoder callbacks never block on stdout: frames queue (bounded) and drain in order.
            let writer = BoundedFrameWriter(
                marksDiscontinuity: config.isStreamV2,
                writeQueue: DispatchQueue(label: "direct-stdout-frames"),
                write: { data in outLock.withLock { writeAllFD(stdoutFD, data: data) } },
                onWriteFailure: {
                    DispatchQueue.global(qos: .userInitiated).async {
                        box.session?.finishStdin()
                        box.session?.cancel()
                    }
                },
                onKeyframeRequest: { windows in box.session?.requestKeyframes(windows) }
            )
            session.videoFrameHandler = { data, windowIndex, isKeyframe in
                writer.submit(data, windowIndex: windowIndex, isKeyframe: isKeyframe)
            }
        }
        return session
    }

    /// Starts reading process stdin and forwarding into this SessionIO (for direct/no-broker mode).
    func startDirectStdinPump() {
        Thread.detachNewThread { [weak self] in
            var buffer = [UInt8](repeating: 0, count: 4096)
            while true {
                let count = Darwin.read(STDIN_FILENO, &buffer, buffer.count)
                if count > 0 {
                    guard let self else { return }
                    self.feedStdinData(Data(buffer.prefix(count)))
                } else if count == 0 {
                    self?.finishStdin()
                    return
                } else {
                    if errno == EINTR { continue }
                    self?.finishStdin()
                    return
                }
            }
        }
    }

    /// Installs process SIGINT/SIGTERM handlers forwarding into this SessionIO (for direct/no-broker mode).
    @discardableResult
    func installDirectSignalHandlers() -> [DispatchSourceSignal] {
        let signalGate = GracefulSignalGate()
        signal(SIGINT, SIG_IGN)
        signal(SIGTERM, SIG_IGN)
        let queue = DispatchQueue(label: "direct-signals")
        let sources = [SIGINT, SIGTERM].map { sig in
            let source = DispatchSource.makeSignalSource(signal: sig, queue: queue)
            source.setEventHandler { [weak self] in
                switch signalGate.receive() {
                case .graceful:
                    self?.deliverSignal(sig)
                case .ignoreDuplicate:
                    break
                case .forceExit:
                    Darwin._exit(128 + sig)
                }
            }
            source.resume()
            return source
        }
        ProcessSignalStore.retain(sources)
        return sources
    }

    // MARK: - Path resolution

    func resolveURL(for path: String) -> URL {
        if path.hasPrefix("/") {
            return URL(fileURLWithPath: path)
        }
        return URL(fileURLWithPath: path, relativeTo: URL(fileURLWithPath: cwd, isDirectory: true)).standardizedFileURL
    }

    /// Every file a session writes goes through this.
    func authorizedOutputURL(for path: String) throws -> URL {
        try OutputRoots.authorize(resolveURL(for: path), environment: environment)
    }

    // MARK: - Output

    func writeStdout(_ data: Data) {
        guard !data.isEmpty else { return }
        stdoutHandler(data)
    }

    /// One framed access unit (header + payload). Routed through the bounded per-consumer
    /// frame queue when present so a slow reader drops stale deltas instead of buffering.
    func writeVideoFrame(_ data: Data, windowIndex: UInt8, isKeyframe: Bool) {
        guard !data.isEmpty else { return }
        if let videoFrameHandler {
            videoFrameHandler(data, windowIndex, isKeyframe)
        } else {
            stdoutHandler(data)
        }
    }

    func setKeyframeRequestHandler(_ handler: @escaping (UInt8) -> Void) {
        keyframeLock.withLock { keyframeRequestHandler = handler }
    }

    /// Asks the capture owner to force IDRs. Always async: callers may be inside an encoder callback.
    func requestKeyframes(_ windows: Set<UInt8>) {
        guard let handler = keyframeLock.withLock({ keyframeRequestHandler }), !windows.isEmpty else { return }
        DispatchQueue.global(qos: .userInitiated).async {
            windows.forEach(handler)
        }
    }

    func writeStderr(_ data: Data) {
        guard !data.isEmpty else { return }
        stderrHandler(data)
    }

    func writeData(_ data: Data, toStderr: Bool = false) {
        if toStderr {
            writeStderr(data)
        } else {
            writeStdout(data)
        }
    }

    func writeString(_ value: String, toStderr: Bool = false) {
        writeData(Data(value.utf8), toStderr: toStderr)
    }

    func emitJSONLine(_ object: [String: Any], toStderr: Bool = false) {
        writeData(jsonLineData(object), toStderr: toStderr)
    }

    func emitJSONObject(_ object: [String: Any], toStderr: Bool = false) {
        let data = (try? JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys])) ?? Data("{}".utf8)
        var payload = data
        payload.append(0x0A)
        writeData(payload, toStderr: toStderr)
    }

    func log(_ type: String, _ message: String) {
        emitJSONLine(["type": type, "msg": message], toStderr: true)
    }

    func logEvent(_ pairs: (String, Any)...) {
        var object: [String: Any] = [:]
        for (key, value) in pairs {
            object[key] = value
        }
        emitJSONLine(object, toStderr: true)
    }

    func logError(_ error: Error, context: [String: Any] = [:]) {
        emitJSONLine(errorObject(error, context: context), toStderr: true)
    }

    func logErrorMessage(code: String, message: String, context: [String: Any] = [:]) {
        var object = context
        object["type"] = "error"
        object["code"] = code
        object["message"] = message
        emitJSONLine(object, toStderr: true)
    }

    func logStreamInterrupted(frames: Int, mediaTimeMs: Double, cause error: Error, context: [String: Any] = [:]) {
        let ns = error as NSError
        var object = context
        object["frames"] = frames
        object["media_time_ms"] = mediaTimeMs
        object["cause"] = "\(ns.domain) \(ns.code): \(ns.localizedDescription)"
        logErrorMessage(
            code: "stream_interrupted",
            message: "capture stream interrupted after \(frames) frames; frames captured so far were kept",
            context: object
        )
    }

    // MARK: - Stdin

    /// Charge at least 1 byte per queued line so empty-line floods still hit maxStdinBufferBytes.
    private static func queuedLineCost(_ line: String) -> Int {
        line.utf8.count + 1
    }

    func feedStdinData(_ data: Data) {
        guard !data.isEmpty else { return }
        if let serveInput {
            serveInput.feed(data)
            return
        }
        var toResume: [(CheckedContinuation<String?, Never>, String?)] = []
        var overflowed = false

        stdinLock.lock()
        if !stdinEOF {
            if queuedStdinBytes + data.count > SessionIO.maxStdinBufferBytes {
                overflowed = true
                stdinEOF = true
                stdinBuffer.removeAll(keepingCapacity: false)
                stdinLines.removeAll(keepingCapacity: false)
                queuedStdinBytes = 0
                while !stdinWaiters.isEmpty {
                    let waiter = stdinWaiters.removeFirst()
                    toResume.append((waiter.continuation, nil))
                }
            } else {
                stdinBuffer.append(data)
                queuedStdinBytes += data.count
                var cursor = stdinBuffer.startIndex
                while let newlineIndex = stdinBuffer[cursor...].firstIndex(of: 0x0A) {
                    let lineData = stdinBuffer[cursor..<newlineIndex]
                    let consumed = newlineIndex - cursor + 1
                    cursor = stdinBuffer.index(after: newlineIndex)
                    var line = String(decoding: lineData, as: UTF8.self)
                    if line.hasSuffix("\r") { line.removeLast() }
                    if !stdinWaiters.isEmpty {
                        queuedStdinBytes = max(0, queuedStdinBytes - consumed)
                        let waiter = stdinWaiters.removeFirst()
                        toResume.append((waiter.continuation, line))
                    } else {
                        queuedStdinBytes = max(0, queuedStdinBytes - consumed) + Self.queuedLineCost(line)
                        stdinLines.append(line)
                    }
                }
                if cursor > stdinBuffer.startIndex {
                    stdinBuffer.removeSubrange(stdinBuffer.startIndex..<cursor)
                }
            }
        }
        stdinLock.unlock()

        for (waiter, line) in toResume {
            waiter.resume(returning: line)
        }

        if overflowed {
            logErrorMessage(
                code: "stdin_overflow",
                message: "stdin buffer exceeded \(SessionIO.maxStdinBufferBytes) bytes; closing session"
            )
            cancel()
        }
    }

    func finishStdin() {
        if let serveInput {
            serveInput.finish()
            return
        }
        var toResume: [(CheckedContinuation<String?, Never>, String?)] = []
        stdinLock.lock()
        if !stdinEOF {
            stdinEOF = true
            if !stdinBuffer.isEmpty {
                let consumed = stdinBuffer.count
                var line = String(decoding: stdinBuffer, as: UTF8.self)
                stdinBuffer.removeAll(keepingCapacity: false)
                if line.hasSuffix("\r") { line.removeLast() }
                if !stdinWaiters.isEmpty {
                    queuedStdinBytes = max(0, queuedStdinBytes - consumed)
                    let waiter = stdinWaiters.removeFirst()
                    toResume.append((waiter.continuation, line))
                } else {
                    queuedStdinBytes = max(0, queuedStdinBytes - consumed) + Self.queuedLineCost(line)
                    stdinLines.append(line)
                }
            }
            while !stdinWaiters.isEmpty {
                let waiter = stdinWaiters.removeFirst()
                toResume.append((waiter.continuation, nil))
            }
        }
        stdinLock.unlock()

        for (waiter, line) in toResume {
            waiter.resume(returning: line)
        }
    }

    func nextStdinLine() async -> String? {
        if Task.isCancelled { return nil }
        let waiterID: UInt64 = stdinLock.withLock {
            nextWaiterID &+= 1
            return nextWaiterID
        }

        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                stdinLock.lock()
                if !stdinLines.isEmpty {
                    let line = stdinLines.removeFirst()
                    queuedStdinBytes = max(0, queuedStdinBytes - Self.queuedLineCost(line))
                    stdinLock.unlock()
                    continuation.resume(returning: line)
                    return
                }
                if stdinEOF || Task.isCancelled {
                    stdinLock.unlock()
                    continuation.resume(returning: nil)
                    return
                }
                stdinWaiters.append((id: waiterID, continuation: continuation))
                stdinLock.unlock()
            }
        } onCancel: {
            let cancelledContinuation: CheckedContinuation<String?, Never>? = stdinLock.withLock {
                guard let idx = stdinWaiters.firstIndex(where: { $0.id == waiterID }) else { return nil }
                return stdinWaiters.remove(at: idx).continuation
            }
            cancelledContinuation?.resume(returning: nil)
        }
    }

    /// Synchronously drains any complete lines already buffered (does not wait for new input).
    func drainBufferedStdinLines() -> [String] {
        stdinLock.lock()
        defer { stdinLock.unlock() }
        let lines = stdinLines
        stdinLines.removeAll(keepingCapacity: false)
        queuedStdinBytes = stdinBuffer.count
        return lines
    }

    // MARK: - Signals / Cancellation

    var isCancelled: Bool {
        cancelLock.withLock { cancelled }
    }

    func onCancel(_ handler: @escaping () -> Void) {
        cancelLock.lock()
        if cancelled {
            cancelLock.unlock()
            handler()
            return
        }
        cancelHandlers.append(handler)
        cancelLock.unlock()
    }

    func deliverSignal(_ signalNumber: Int32) {
        _ = signalNumber
        cancel()
    }

    func cancel() {
        cancelLock.lock()
        if cancelled {
            cancelLock.unlock()
            return
        }
        cancelled = true
        let handlers = cancelHandlers
        cancelHandlers.removeAll(keepingCapacity: false)
        cancelLock.unlock()

        for handler in handlers {
            handler()
        }
    }
}

@discardableResult
func writeAllFD(_ fd: Int32, data: Data) -> Bool {
    guard !data.isEmpty else { return true }
    return data.withUnsafeBytes { buffer in
        guard let baseAddress = buffer.baseAddress else { return true }
        let bytes = baseAddress.assumingMemoryBound(to: UInt8.self)
        var written = 0
        while written < data.count {
            let n = Darwin.write(fd, bytes.advanced(by: written), data.count - written)
            if n > 0 {
                written += n
            } else if n < 0 && errno == EINTR {
                continue
            } else {
                return false
            }
        }
        return true
    }
}
