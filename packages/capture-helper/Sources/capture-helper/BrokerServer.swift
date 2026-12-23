import Darwin
import Foundation

private final class BrokerClientConnection: @unchecked Sendable {
    let id: UInt64
    private let fdLock = NSLock()
    private var fd: Int32
    private var closed = false
    private var readerFinished = false
    private var writerFinished = false
    private var onDisconnect: (() -> Void)?

    private let writeQueue: DispatchQueue
    private let pendingLock = NSLock()
    private var pendingBytes = 0
    /// Bound for non-video payloads (stderr events, record/list/doctor stdout). Streaming video
    /// frames use their own 2 MiB `BoundedFrameWriter`, so recordings and JSON are never dropped.
    private let maxPendingBytes = 64 * 1024 * 1024

    init(id: UInt64, fd: Int32) {
        self.id = id
        self.fd = fd
        self.writeQueue = DispatchQueue(label: "broker-conn-write-\(id)")
    }

    func setDisconnectHandler(_ handler: @escaping () -> Void) {
        let alreadyClosed = fdLock.withLock { () -> Bool in
            onDisconnect = handler
            return closed
        }
        if alreadyClosed {
            handler()
        }
    }

    func currentFD() -> Int32 {
        fdLock.withLock { fd }
    }

    func sendImmediate(type: BrokerFrameType, payload: Data) -> Bool {
        let targetFD = fdLock.withLock { closed ? -1 : fd }
        guard targetFD >= 0 else { return false }
        return BrokerWire.writeFrame(fd: targetFD, type: type, payload: payload)
    }

    func send(type: BrokerFrameType, payload: Data) {
        guard !payload.isEmpty || type == .exit else { return }
        let overLimit: Bool = pendingLock.withLock {
            if pendingBytes + payload.count > maxPendingBytes {
                return true
            }
            pendingBytes += payload.count
            return false
        }
        if overLimit {
            abortFromWriteFailure()
            return
        }

        writeQueue.async { [self] in
            defer {
                pendingLock.withLock { pendingBytes = max(0, pendingBytes - payload.count) }
            }
            let targetFD = fdLock.withLock { closed ? -1 : fd }
            guard targetFD >= 0 else { return }
            if !BrokerWire.writeFrame(fd: targetFD, type: type, payload: payload) {
                abortFromWriteFailure()
            }
        }
    }

    /// Enables the bounded (2 MiB) streaming video queue for a framed capture session.
    func makeVideoFrameHandler(
        marksDiscontinuity: Bool,
        onKeyframeRequest: @escaping (Set<UInt8>) -> Void
    ) -> (Data, UInt8, Bool) -> Void {
        let writer = BoundedFrameWriter(
            marksDiscontinuity: marksDiscontinuity,
            writeQueue: writeQueue,
            write: { [weak self] data in
                guard let self else { return true }
                let targetFD = self.fdLock.withLock { self.closed ? -1 : self.fd }
                // A closed connection already ran its disconnect handler; drop silently.
                guard targetFD >= 0 else { return true }
                return BrokerWire.writeFrame(fd: targetFD, type: .stdout, payload: data)
            },
            onWriteFailure: { [weak self] in self?.abortFromWriteFailure() },
            onKeyframeRequest: onKeyframeRequest
        )
        return { data, windowIndex, isKeyframe in
            writer.submit(data, windowIndex: windowIndex, isKeyframe: isKeyframe)
        }
    }

    func sendExitAndClose(exitCode: Int32) {
        writeQueue.sync { [self] in
            let targetFD = fdLock.withLock { (writerFinished || closed) ? -1 : fd }
            if targetFD >= 0 {
                let payload = BrokerWire.encodeInt32Payload(exitCode)
                _ = BrokerWire.writeFrame(fd: targetFD, type: .exit, payload: payload)
            }
            fdLock.lock()
            if !writerFinished {
                closed = true
                writerFinished = true
                onDisconnect = nil
                let shutdownFD = fd
                if shutdownFD >= 0 {
                    _ = Darwin.shutdown(shutdownFD, SHUT_RDWR)
                }
                closeFDIfReadyLocked()
            }
            fdLock.unlock()
        }
    }

    func markWriterFinishedWithoutExit() {
        writeQueue.sync { [self] in
            fdLock.lock()
            if !writerFinished {
                closed = true
                writerFinished = true
                onDisconnect = nil
                let shutdownFD = fd
                if shutdownFD >= 0 {
                    _ = Darwin.shutdown(shutdownFD, SHUT_RDWR)
                }
                closeFDIfReadyLocked()
            }
            fdLock.unlock()
        }
    }

    func markReaderFinished() {
        fdLock.lock()
        readerFinished = true
        closeFDIfReadyLocked()
        fdLock.unlock()
    }

    private func abortFromWriteFailure() {
        let handler: (() -> Void)? = fdLock.withLock {
            if closed { return nil }
            closed = true
            let callback = onDisconnect
            onDisconnect = nil
            if fd >= 0 {
                _ = Darwin.shutdown(fd, SHUT_RDWR)
            }
            return callback
        }
        if let handler {
            // Always run disconnect cleanup asynchronously off the caller's thread so an
            // overflow inside an encoder callback can never deadlock on CaptureDelegate.encodeLock.
            DispatchQueue.global(qos: .userInitiated).async {
                handler()
            }
        }
    }

    private func closeFDIfReadyLocked() {
        if readerFinished && writerFinished && fd >= 0 {
            Darwin.close(fd)
            fd = -1
        }
    }
}

final class BrokerServer: @unchecked Sendable {
    let socketPath: String
    let idleTimeoutSeconds: Double
    let detached: Bool

    private let stateLock = NSLock()
    private var listenFD: Int32 = -1
    private var startedAtUnixSeconds: Int64 = 0
    private var isShuttingDown = false
    private var nextConnectionID: UInt64 = 0
    private var activeConnectionIDs: Set<UInt64> = []
    private var activeSessions: [UInt64: SessionIO] = [:]
    private var idleTimer: DispatchSourceTimer?
    private var signalSources: [DispatchSourceSignal] = []
    private var shutdownSemaphore: DispatchSemaphore?
    private let timerQueue = DispatchQueue(label: "broker-idle-timer")

    init(socketPath: String, idleTimeoutSeconds: Double, detached: Bool) {
        self.socketPath = socketPath
        self.idleTimeoutSeconds = idleTimeoutSeconds
        self.detached = detached
    }

    func start() throws {
        signal(SIGPIPE, SIG_IGN)
        if detached {
            _ = Darwin.setsid()
            // Do not hold the starting caller's working directory; a relative socket path needs it.
            if socketPath.hasPrefix("/") { _ = Darwin.chdir("/") }
        }

        // Refuse to bind/host a broker without an active WindowServer / Aqua GUI session
        // (unless explicitly opted in for headless CI transport tests).
        guard canHostBrokerSession() else {
            throw CaptureError.windowServerUnavailable(
                "WindowServer / GUI session is unavailable; refusing to start capture-helper broker without an active macOS GUI session"
            )
        }

        // Validate socket path length before acquiring the lock.
        var addr = try BrokerWire.makeUnixAddress(path: socketPath)

        let startedAt = Int64(Date().timeIntervalSince1970)
        stateLock.withLock { startedAtUnixSeconds = startedAt }
        let marker = CaptureAccess.brokerMarker(
            startedAtUnixSeconds: startedAt,
            socketPath: socketPath
        )
        try CaptureAccess.acquire(marker: marker)

        do {
            let parentDir = URL(fileURLWithPath: socketPath).deletingLastPathComponent().path
            if !FileManager.default.fileExists(atPath: parentDir) {
                try FileManager.default.createDirectory(atPath: parentDir, withIntermediateDirectories: true)
            }

            // Safe to unlink a stale socket now that we hold the exclusive host lock,
            // but refuse to unlink non-socket paths (regular files, directories, symlinks, other owners).
            try validateAndUnlinkStaleSocket(at: socketPath)

            let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
            guard fd >= 0 else {
                throw CaptureError.setupFailed("cannot create broker socket: \(String(cString: strerror(errno)))")
            }
            BrokerWire.configureSocketFD(fd)

            let oldMask = Darwin.umask(0o177)
            let bindResult = withUnsafePointer(to: &addr) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                    Darwin.bind(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
                }
            }
            _ = Darwin.umask(oldMask)
            guard bindResult == 0 else {
                let err = errno
                Darwin.close(fd)
                throw CaptureError.setupFailed("cannot bind broker socket \(socketPath): \(String(cString: strerror(err)))")
            }
            _ = Darwin.chmod(socketPath, S_IRUSR | S_IWUSR)

            guard Darwin.listen(fd, 64) == 0 else {
                let err = errno
                Darwin.close(fd)
                _ = Darwin.unlink(socketPath)
                throw CaptureError.setupFailed("cannot listen on broker socket \(socketPath): \(String(cString: strerror(err)))")
            }

            stateLock.withLock {
                listenFD = fd
                if idleTimeoutSeconds > 0 {
                    armIdleTimerLocked()
                }
            }
        } catch {
            CaptureAccess.release()
            throw error
        }

        installBrokerSignalHandlers()

        Thread.detachNewThread { [self] in
            self.acceptLoop()
        }
    }

    private func installBrokerSignalHandlers() {
        signal(SIGINT, SIG_IGN)
        signal(SIGTERM, SIG_IGN)
        let queue = DispatchQueue(label: "broker-signals")
        let sources = [SIGINT, SIGTERM].map { sig in
            let source = DispatchSource.makeSignalSource(signal: sig, queue: queue)
            source.setEventHandler { [self] in
                self.initiateShutdown(fromIdleTimer: false)
            }
            source.resume()
            return source
        }
        stateLock.withLock {
            signalSources = sources
        }
        ProcessSignalStore.retain(sources)
    }

    private func armIdleTimerLocked() {
        idleTimer?.cancel()
        idleTimer = nil
        guard idleTimeoutSeconds > 0, !isShuttingDown, activeConnectionIDs.isEmpty else { return }
        let timer = DispatchSource.makeTimerSource(queue: timerQueue)
        timer.schedule(deadline: .now() + idleTimeoutSeconds)
        timer.setEventHandler { [self] in
            self.initiateShutdown(fromIdleTimer: true)
        }
        idleTimer = timer
        timer.resume()
    }

    private func acceptLoop() {
        while true {
            let serverFD = stateLock.withLock { isShuttingDown ? -1 : listenFD }
            guard serverFD >= 0 else { return }

            let clientFD = Darwin.accept(serverFD, nil, nil)
            if clientFD < 0 {
                let err = errno
                if err == EINTR { continue }
                let shuttingDown = stateLock.withLock { isShuttingDown }
                if shuttingDown { return }
                Thread.sleep(forTimeInterval: 0.01)
                continue
            }

            BrokerWire.configureSocketFD(clientFD, sendTimeoutSeconds: 10)

            var peerUID: uid_t = 0
            var peerGID: gid_t = 0
            guard getpeereid(clientFD, &peerUID, &peerGID) == 0, peerUID == getuid() else {
                Darwin.close(clientFD)
                continue
            }

            let connID: UInt64? = stateLock.withLock {
                if isShuttingDown { return nil }
                idleTimer?.cancel()
                idleTimer = nil
                nextConnectionID += 1
                let id = nextConnectionID
                activeConnectionIDs.insert(id)
                return id
            }
            guard let connID else {
                Darwin.close(clientFD)
                continue
            }

            Thread.detachNewThread { [self] in
                self.handleConnection(id: connID, fd: clientFD)
            }
        }
    }

    private func handleConnection(id: UInt64, fd: Int32) {
        let connection = BrokerClientConnection(id: id, fd: fd)
        var handedOffToTask = false

        defer {
            connection.markReaderFinished()
            if !handedOffToTask {
                connection.markWriterFinishedWithoutExit()
                finishConnection(id: id)
            }
        }

        let brokerSnapshot = stateLock.withLock { (startedAtUnixSeconds, activeSessions.count) }
        let hello = BrokerHello(
            protocolVersion: BrokerConfig.protocolVersion,
            brokerVersion: BuildInfo.version,
            brokerPid: getpid(),
            brokerStartedAtUnixSeconds: brokerSnapshot.0 > 0 ? brokerSnapshot.0 : nil,
            activeSessionCount: brokerSnapshot.1,
            streamProtocolVersions: StreamProtocol.supportedVersions,
            capabilities: BuildInfo.capabilities
        )
        guard let helloData = try? JSONEncoder().encode(hello),
              connection.sendImmediate(type: .hello, payload: helloData) else {
            return
        }

        let firstFrame: BrokerFrame
        do {
            firstFrame = try BrokerWire.readFrame(fd: fd, maxPayloadBytes: BrokerConfig.maxServerInboundFrameBytes)
        } catch {
            return
        }

        guard firstFrame.type == .request else {
            return
        }

        let request: BrokerSessionRequest
        do {
            request = try JSONDecoder().decode(BrokerSessionRequest.self, from: firstFrame.payload)
        } catch {
            let errData = jsonLineData([
                "type": "error",
                "code": "setup_failed",
                "message": "invalid broker session request: \(error)"
            ])
            _ = connection.sendImmediate(type: .stderr, payload: errData)
            connection.sendExitAndClose(exitCode: 1)
            handedOffToTask = true
            finishConnection(id: id)
            return
        }

        guard request.protocolVersion == BrokerConfig.protocolVersion else {
            let errData = jsonLineData([
                "type": "error",
                "code": "setup_failed",
                "message": "incompatible broker protocol version \(request.protocolVersion); broker supports \(BrokerConfig.protocolVersion)"
            ])
            _ = connection.sendImmediate(type: .stderr, payload: errData)
            connection.sendExitAndClose(exitCode: 1)
            handedOffToTask = true
            finishConnection(id: id)
            return
        }

        do {
            try CaptureLimits.validate(request.config)
        } catch {
            let errData = jsonLineData(errorObject(error))
            _ = connection.sendImmediate(type: .stderr, payload: errData)
            connection.sendExitAndClose(exitCode: 1)
            handedOffToTask = true
            finishConnection(id: id)
            return
        }

        let brokerInfo = BrokerRuntimeInfo(
            pid: getpid(),
            startedAtUnixSeconds: brokerSnapshot.0,
            activeSessionCount: brokerSnapshot.1,
            socketPath: socketPath
        )
        final class WeakSessionBox: @unchecked Sendable {
            weak var session: SessionIO?
        }
        let sessionBox = WeakSessionBox()
        var videoFrameHandler: ((Data, UInt8, Bool) -> Void)? = nil
        if request.config.command == .capture && request.config.framed {
            videoFrameHandler = connection.makeVideoFrameHandler(
                marksDiscontinuity: request.config.isStreamV2,
                onKeyframeRequest: { windows in sessionBox.session?.requestKeyframes(windows) }
            )
        }
        let session = SessionIO(
            config: request.config,
            cwd: request.cwd,
            environment: request.environment,
            executablePath: request.executablePath,
            isBrokerSession: true,
            brokerInfo: brokerInfo,
            stdoutHandler: { data in
                connection.send(type: .stdout, payload: data)
            },
            stderrHandler: { data in
                connection.send(type: .stderr, payload: data)
            },
            videoFrameHandler: videoFrameHandler
        )
        sessionBox.session = session

        connection.setDisconnectHandler { [weak session] in
            session?.finishStdin()
            session?.cancel()
        }

        let alreadyShuttingDown = stateLock.withLock { () -> Bool in
            activeSessions[id] = session
            return isShuttingDown
        }
        if alreadyShuttingDown {
            session.cancel()
        }

        let sessionCompleted = LockedFlag()
        let fallbackLock = NSLock()
        var fallbackWorkItem: DispatchWorkItem?
        handedOffToTask = true

        let sessionTask = Task { [self] in
            let exitCode = await executeCommand(request.config, session: session)
            sessionCompleted.set()
            let pendingFallback = fallbackLock.withLock { () -> DispatchWorkItem? in
                let item = fallbackWorkItem
                fallbackWorkItem = nil
                return item
            }
            pendingFallback?.cancel()
            session.finishStdin()
            connection.sendExitAndClose(exitCode: exitCode)
            self.finishConnection(id: id)
        }
        session.onCancel {
            if request.config.command != .record && request.config.command != .capture {
                sessionTask.cancel()
            }
        }

        let maxInboundBytes = request.config.command == .serve
            ? ServeProtocol.maxInboundFrameBytes
            : BrokerConfig.maxServerInboundFrameBytes
        // Read client stdin/signal frames until EOF, error, or session completion.
        while true {
            do {
                let frame = try BrokerWire.readFrame(fd: fd, maxPayloadBytes: maxInboundBytes)
                switch frame.type {
                case .stdin:
                    session.feedStdinData(frame.payload)
                case .stdinEOF:
                    session.finishStdin()
                case .signal:
                    let sig = BrokerWire.decodeInt32Payload(frame.payload) ?? SIGTERM
                    session.deliverSignal(sig)
                default:
                    break
                }
            } catch {
                if !sessionCompleted.isSet {
                    session.finishStdin()
                    session.cancel()
                    let fallbackDelay = disconnectCleanupFallbackSeconds(for: request.config.command)
                    let work = DispatchWorkItem { [self] in
                        guard !sessionCompleted.isSet else { return }
                        session.finishStdin()
                        session.cancel()
                        connection.markWriterFinishedWithoutExit()
                        self.finishConnection(id: id)
                    }
                    let shouldSchedule: Bool = fallbackLock.withLock {
                        if sessionCompleted.isSet { return false }
                        fallbackWorkItem = work
                        return true
                    }
                    if shouldSchedule {
                        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + fallbackDelay, execute: work)
                    }
                }
                return
            }
        }
    }

    private func disconnectCleanupFallbackSeconds(for command: CommandMode) -> Double {
        if let raw = ProcessInfo.processInfo.environment["CAPTURE_HELPER_TEST_DISCONNECT_CLEANUP_SECONDS"],
           let value = Double(raw),
           value.isFinite,
           value > 0 {
            return value
        }
        switch command {
        case .record, .capture:
            return 10.0
        default:
            return 2.0
        }
    }

    private func finishConnection(id: UInt64) {
        let signalWaiter: DispatchSemaphore? = stateLock.withLock {
            let removedSession = activeSessions.removeValue(forKey: id)
            let removedConnection = activeConnectionIDs.remove(id)
            guard removedSession != nil || removedConnection != nil else {
                return nil
            }
            if activeConnectionIDs.isEmpty {
                if isShuttingDown {
                    let sem = shutdownSemaphore
                    shutdownSemaphore = nil
                    return sem
                }
                if idleTimeoutSeconds > 0 {
                    armIdleTimerLocked()
                }
            }
            return nil
        }
        signalWaiter?.signal()
    }

    private func initiateShutdown(fromIdleTimer: Bool) {
        let context: (sessions: [SessionIO], waitSemaphore: DispatchSemaphore?)? = stateLock.withLock {
            if fromIdleTimer && !activeConnectionIDs.isEmpty {
                return nil
            }
            if isShuttingDown {
                return nil
            }
            isShuttingDown = true
            idleTimer?.cancel()
            idleTimer = nil

            if listenFD >= 0 {
                let fd = listenFD
                listenFD = -1
                _ = Darwin.unlink(socketPath)
                _ = Darwin.shutdown(fd, SHUT_RDWR)
                Darwin.close(fd)
            }

            let sessions = Array(activeSessions.values)
            if activeConnectionIDs.isEmpty {
                return (sessions, nil)
            }
            let sem = DispatchSemaphore(value: 0)
            shutdownSemaphore = sem
            return (sessions, sem)
        }

        guard let context else { return }

        for session in context.sessions {
            session.finishStdin()
            session.cancel()
        }

        if let waitSemaphore = context.waitSemaphore {
            _ = waitSemaphore.wait(timeout: .now() + 5.0)
        }

        CaptureAccess.release()
        exit(0)
    }
}

private final class LockedFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var flag = false

    var isSet: Bool {
        lock.withLock { flag }
    }

    func set() {
        lock.withLock { flag = true }
    }
}

func validateAndUnlinkStaleSocket(at socketPath: String) throws {
    var st = stat()
    if Darwin.lstat(socketPath, &st) == 0 {
        let fileType = st.st_mode & S_IFMT
        guard fileType == S_IFSOCK else {
            throw CaptureError.setupFailed("refusing to remove non-socket path at broker socket location: \(socketPath)")
        }
        guard st.st_uid == getuid() else {
            throw CaptureError.setupFailed("refusing to remove broker socket owned by another user: \(socketPath)")
        }
        guard Darwin.unlink(socketPath) == 0 else {
            throw CaptureError.setupFailed("cannot remove stale broker socket \(socketPath): \(String(cString: strerror(errno)))")
        }
    } else if errno != ENOENT {
        throw CaptureError.setupFailed("cannot inspect broker socket path \(socketPath): \(String(cString: strerror(errno)))")
    }
}

private let brokerOrphanKey = "CAPTURE_HELPER_BROKER_ORPHAN"

func runBrokerDaemon(_ config: Config) -> Never {
    var environment = ProcessInfo.processInfo.environment
    if config.daemonDetached, environment.updateValue("1", forKey: brokerOrphanKey) == nil {
        do {
            try spawnBrokerProcess(
                executablePath: currentExecutablePath(),
                arguments: Array(CommandLine.arguments.dropFirst()),
                environment: environment
            )
            exit(0)
        } catch {
            exit(1)
        }
    }
    let socketPath = BrokerConfig.socketPath(explicit: config.socketPath)
    let idleTimeout = config.idleTimeoutSeconds ?? 0.0
    let server = BrokerServer(
        socketPath: socketPath,
        idleTimeoutSeconds: idleTimeout,
        detached: config.daemonDetached
    )
    do {
        try server.start()
    } catch {
        if !config.daemonDetached {
            logError(error)
        }
        exit(1)
    }
    dispatchMain()
}
