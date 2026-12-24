import Darwin
import Foundation

func runBrokerClient(_ config: Config) -> Never {
    signal(SIGPIPE, SIG_IGN)
    let environment = ProcessInfo.processInfo.environment
    let socketPath = BrokerConfig.socketPath(explicit: config.socketPath, environment: environment)

    let connection: (fd: Int32, hello: BrokerHello)
    switch connectOrSpawnBroker(socketPath: socketPath, environment: environment) {
    case .connected(let fd, let hello):
        connection = (fd, hello)
    case .legacyLockBusy:
        let busyError = CaptureError.captureBusy(
            "another capture-helper command is using ScreenCaptureKit on this host; wait for it to finish"
        )
        handleBrokerUnavailable(config, error: busyError)
    case .failed(let error):
        handleBrokerUnavailable(config, error: error)
    }

    let fd = connection.fd
    let hello = connection.hello
    guard hello.protocolVersion == BrokerConfig.protocolVersion else {
        Darwin.close(fd)
        let err = CaptureError.setupFailed(
            "incompatible broker protocol version \(hello.protocolVersion); client expects \(BrokerConfig.protocolVersion)"
        )
        handleBrokerUnavailable(config, error: err)
    }

    if let error = missingOutputRootsError(config, hello: hello, environment: environment) {
        Darwin.close(fd)
        handleBrokerUnavailable(config, error: error)
    }

    if config.isStreamV2 && !(hello.streamProtocolVersions ?? []).contains(StreamProtocol.v2) {
        Darwin.close(fd)
        handleBrokerUnavailable(config, error: CaptureError.setupFailed(
            "running capture-helper broker \(hello.brokerVersion) (pid \(hello.brokerPid)) does not support --protocol-version 2; other slots may be using it, so wait for it to exit when idle and retry"
        ))
    }

    let requestData: Data
    do {
        requestData = try encodeBrokerSessionRequest(config, environment: environment)
    } catch {
        Darwin.close(fd)
        logError(CaptureError.setupFailed("failed to encode broker request: \(error)"))
        exit(1)
    }

    let sendLock = NSLock()
    let sendFrame: (BrokerFrameType, Data) -> Bool = { type, payload in
        sendLock.withLock {
            BrokerWire.writeFrame(fd: fd, type: type, payload: payload)
        }
    }

    guard sendFrame(.request, requestData) else {
        Darwin.close(fd)
        logError(CaptureError.setupFailed("failed to send session request to capture-helper broker"))
        exit(1)
    }

    // Forward SIGINT/SIGTERM to the broker so active recordings finalize cleanly before exit.
    // Arm the grace timer BEFORE attempting socket writes, and send the frame off-queue so a
    // blocked socket write can never delay the grace timeout or block a second forced signal.
    let signalGate = GracefulSignalGate()
    signal(SIGINT, SIG_IGN)
    signal(SIGTERM, SIG_IGN)
    let signalQueue = DispatchQueue(label: "broker-client-signals")
    let sendSignalQueue = DispatchQueue(label: "broker-client-signal-send")
    let graceTimerQueue = DispatchQueue(label: "broker-client-signal-grace")
    let signalGraceSeconds: TimeInterval = (config.command == .record) ? 10.0 : 2.0
    let signalSources = [SIGINT, SIGTERM].map { sig in
        let source = DispatchSource.makeSignalSource(signal: sig, queue: signalQueue)
        source.setEventHandler {
            switch signalGate.receive() {
            case .graceful:
                graceTimerQueue.asyncAfter(deadline: .now() + signalGraceSeconds) {
                    _ = Darwin.shutdown(fd, SHUT_RDWR)
                    Darwin._exit(128 + sig)
                }
                sendSignalQueue.async {
                    _ = sendFrame(.signal, BrokerWire.encodeInt32Payload(sig))
                }
            case .ignoreDuplicate:
                break
            case .forceExit:
                _ = Darwin.shutdown(fd, SHUT_RDWR)
                Darwin._exit(128 + sig)
            }
        }
        source.resume()
        return source
    }
    ProcessSignalStore.retain(signalSources)

    // Only read client stdin for interactive framed sessions so non-interactive commands
    // never consume bytes from a parent shell pipeline.
    let needsStdin = config.framed && (
        config.command == .capture || (config.command == .record && config.durationSeconds == nil)
    )
    if needsStdin {
        Thread.detachNewThread {
            var buffer = [UInt8](repeating: 0, count: 16 * 1024)
            while true {
                let count = Darwin.read(STDIN_FILENO, &buffer, buffer.count)
                if count > 0 {
                    let data = Data(buffer.prefix(count))
                    if !sendFrame(.stdin, data) { return }
                } else if count == 0 {
                    _ = sendFrame(.stdinEOF, Data())
                    return
                } else {
                    if errno == EINTR { continue }
                    _ = sendFrame(.stdinEOF, Data())
                    return
                }
            }
        }
    }

    // Read outbound frames from broker until exit frame or disconnect.
    while true {
        do {
            let frame = try BrokerWire.readFrame(fd: fd, maxPayloadBytes: BrokerConfig.maxClientInboundFrameBytes)
            switch frame.type {
            case .stdout:
                if !writeAllFD(STDOUT_FILENO, data: frame.payload) {
                    _ = Darwin.shutdown(fd, SHUT_RDWR)
                    Darwin.close(fd)
                    exit(0)
                }
            case .stderr:
                _ = writeAllFD(STDERR_FILENO, data: frame.payload)
            case .exit:
                let code = BrokerWire.decodeInt32Payload(frame.payload) ?? 0
                Darwin.close(fd)
                exit(code)
            default:
                break
            }
        } catch {
            Darwin.close(fd)
            logErrorMessage(code: "stream_stopped", message: "capture-helper broker connection closed unexpectedly")
            exit(1)
        }
    }
}

func encodeBrokerSessionRequest(_ config: Config, environment: [String: String]) throws -> Data {
    try JSONEncoder().encode(BrokerSessionRequest(
        protocolVersion: BrokerConfig.protocolVersion,
        clientVersion: BuildInfo.version,
        config: config,
        cwd: FileManager.default.currentDirectoryPath,
        executablePath: currentExecutablePath(),
        environment: BrokerConfig.forwardedEnvironment(from: environment)
    ))
}

/// A broker that cannot limit this session's output must not write for it. Busy, because such a
/// broker exits once idle and a retry then starts a current one.
func missingOutputRootsError(_ config: Config, hello: BrokerHello, environment: [String: String]) -> CaptureError? {
    guard environment[OutputRoots.environmentKey] != nil,
          [.record, .snapshot, .serve].contains(config.command),
          !(hello.capabilities ?? []).contains(OutputRoots.capability) else { return nil }
    return .captureBusy(
        "running capture-helper broker \(hello.brokerVersion) (pid \(hello.brokerPid)) does not support \(OutputRoots.capability); other slots may be using it, so wait for it to exit when idle and retry"
    )
}

enum BrokerConnectOutcome {
    case connected(Int32, BrokerHello)
    case legacyLockBusy
    case failed(Error)
}

private enum HandshakeAttempt {
    case connected(Int32, BrokerHello)
    case unauthorizedPeer
    case unavailable
}

func connectOrSpawnBroker(
    socketPath: String,
    environment: [String: String]
) -> BrokerConnectOutcome {
    let deadline = Date().addingTimeInterval(3.0)

    // Fast path: broker already listening.
    switch tryConnectAndHandshake(socketPath: socketPath, timeoutSeconds: 1.0) {
    case .connected(let fd, let hello):
        return .connected(fd, hello)
    case .unauthorizedPeer:
        return .failed(CaptureError.setupFailed(
            "refusing to connect to broker socket \(socketPath): peer UID does not match current user"
        ))
    case .unavailable:
        break
    }

    // Validate socket path before spawning so non-socket paths or overlong paths fail fast.
    if let pathError = validateClientSocketPath(socketPath) {
        return .failed(pathError)
    }

    // Check lock state before spawning to preserve legacy/direct capture_busy immediately.
    var lockState = CaptureAccess.probeLockState(environment: environment)
    if lockState == .heldByOther {
        // Brief grace check in case a racing broker just took flock and is writing its marker.
        for _ in 0..<2 {
            Thread.sleep(forTimeInterval: 0.02)
            let remaining = max(0.05, deadline.timeIntervalSinceNow)
            switch tryConnectAndHandshake(socketPath: socketPath, timeoutSeconds: min(remaining, 0.5)) {
            case .connected(let fd, let hello):
                return .connected(fd, hello)
            case .unauthorizedPeer:
                return .failed(CaptureError.setupFailed(
                    "refusing to connect to broker socket \(socketPath): peer UID does not match current user"
                ))
            case .unavailable:
                break
            }
            lockState = CaptureAccess.probeLockState(environment: environment)
            if lockState != .heldByOther { break }
        }
        if lockState == .heldByOther {
            return .legacyLockBusy
        }
    }

    if lockState == .free {
        guard canHostBrokerSession(environment: environment) else {
            return .failed(CaptureError.windowServerUnavailable(
                "WindowServer / GUI session is unavailable; refusing to spawn a headless capture-helper broker"
            ))
        }
        do {
            try spawnDetachedBroker(
                executablePath: currentExecutablePath(),
                socketPath: socketPath,
                idleTimeout: BrokerConfig.autoSpawnIdleTimeout(environment: environment),
                environment: environment
            )
        } catch {
            return .failed(error)
        }
    }

    // Wait for our spawned broker (or a concurrently spawned broker) to start listening.
    var delay: TimeInterval = 0.01
    var spawnedAgain = false

    while true {
        let remaining = deadline.timeIntervalSinceNow
        if remaining <= 0 { break }

        switch tryConnectAndHandshake(socketPath: socketPath, timeoutSeconds: min(remaining, 1.0)) {
        case .connected(let fd, let hello):
            return .connected(fd, hello)
        case .unauthorizedPeer:
            return .failed(CaptureError.setupFailed(
                "refusing to connect to broker socket \(socketPath): peer UID does not match current user"
            ))
        case .unavailable:
            break
        }

        let state = CaptureAccess.probeLockState(environment: environment)
        switch state {
        case .heldByOther:
            // A legacy/direct process won the lock while we were starting.
            Thread.sleep(forTimeInterval: 0.02)
            let rem = max(0.05, deadline.timeIntervalSinceNow)
            switch tryConnectAndHandshake(socketPath: socketPath, timeoutSeconds: min(rem, 0.5)) {
            case .connected(let fd, let hello):
                return .connected(fd, hello)
            case .unauthorizedPeer:
                return .failed(CaptureError.setupFailed(
                    "refusing to connect to broker socket \(socketPath): peer UID does not match current user"
                ))
            case .unavailable:
                break
            }
            if CaptureAccess.probeLockState(environment: environment) == .heldByOther {
                return .legacyLockBusy
            }
        case .heldByBroker(let heldSocket):
            // One broker owns the host, whatever socket its starter chose: join it.
            guard let heldSocket, heldSocket != socketPath else { break }
            switch tryConnectAndHandshake(socketPath: heldSocket, timeoutSeconds: min(remaining, 1.0)) {
            case .connected(let fd, let hello):
                // Too old to list capabilities: its features are unknown, so wait for it to exit.
                guard hello.capabilities != nil else {
                    Darwin.close(fd)
                    return .legacyLockBusy
                }
                return .connected(fd, hello)
            case .unauthorizedPeer:
                return .legacyLockBusy
            case .unavailable:
                break
            }
        case .free:
            // Previous broker might have finished an idle shutdown right as we connected; spawn once more.
            guard canHostBrokerSession(environment: environment) else {
                return .failed(CaptureError.windowServerUnavailable(
                    "WindowServer / GUI session is unavailable; refusing to spawn a headless capture-helper broker"
                ))
            }
            if !spawnedAgain && remaining > 0.3 {
                spawnedAgain = true
                try? spawnDetachedBroker(
                    executablePath: currentExecutablePath(),
                    socketPath: socketPath,
                    idleTimeout: BrokerConfig.autoSpawnIdleTimeout(environment: environment),
                    environment: environment
                )
            }
        }
        let sleepTime = min(delay, max(0, deadline.timeIntervalSinceNow))
        if sleepTime > 0 {
            Thread.sleep(forTimeInterval: sleepTime)
        }
        delay = min(delay * 1.4, 0.05)
    }

    if case .heldByBroker(let heldSocket?) = CaptureAccess.probeLockState(environment: environment),
       heldSocket != socketPath {
        return .legacyLockBusy
    }
    return .failed(CaptureError.setupFailed("timed out connecting to capture-helper broker at \(socketPath)"))
}

private func validateClientSocketPath(_ socketPath: String) -> Error? {
    do {
        _ = try BrokerWire.makeUnixAddress(path: socketPath)
    } catch {
        return CaptureError.setupFailed("\(error)")
    }
    var st = stat()
    if Darwin.lstat(socketPath, &st) == 0 {
        let fileType = st.st_mode & S_IFMT
        if fileType != S_IFSOCK {
            return CaptureError.setupFailed("refusing to use non-socket path as broker socket: \(socketPath)")
        }
        if st.st_uid != getuid() {
            return CaptureError.setupFailed("refusing to use broker socket owned by another user: \(socketPath)")
        }
    }
    return nil
}

private func tryConnectAndHandshake(socketPath: String, timeoutSeconds: Double) -> HandshakeAttempt {
    guard var addr = try? BrokerWire.makeUnixAddress(path: socketPath) else {
        return .unavailable
    }
    let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return .unavailable }
    BrokerWire.configureSocketFD(fd, sendTimeoutSeconds: 10)

    let connectResult = withUnsafePointer(to: &addr) { ptr in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
            Darwin.connect(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    guard connectResult == 0 else {
        Darwin.close(fd)
        return .unavailable
    }

    // Verify broker peer UID before accepting hello or sending any request/paths/env.
    var peerUID: uid_t = 0
    var peerGID: gid_t = 0
    guard getpeereid(fd, &peerUID, &peerGID) == 0, peerUID == getuid() else {
        Darwin.close(fd)
        return .unauthorizedPeer
    }

    let handshakeDeadline = DispatchTime.now() + max(0.05, timeoutSeconds)
    do {
        let frame = try BrokerWire.readFrame(
            fd: fd,
            maxPayloadBytes: BrokerConfig.maxClientInboundFrameBytes,
            deadline: handshakeDeadline
        )
        guard frame.type == .hello else {
            Darwin.close(fd)
            return .unavailable
        }
        let hello = try JSONDecoder().decode(BrokerHello.self, from: frame.payload)
        // Clear receive timeout for normal streaming/recording sessions.
        BrokerWire.setReceiveTimeout(fd, seconds: nil)
        return .connected(fd, hello)
    } catch {
        // Broker may have shut down from idle timeout right as we connected, or stalled; let caller retry within deadline.
        Darwin.close(fd)
        return .unavailable
    }
}

/// Starts a broker that belongs to no caller. The first process only starts the second and exits, so
/// launchd is the broker's parent and stopping a caller's process tree does not reach it.
private func spawnDetachedBroker(
    executablePath: String,
    socketPath: String,
    idleTimeout: Double,
    environment: [String: String]
) throws {
    try spawnBrokerProcess(executablePath: executablePath, arguments: [
        "daemon",
        "--socket", socketPath,
        "--idle-timeout", String(idleTimeout),
        "--detached"
    ], environment: BrokerConfig.daemonEnvironment(from: environment))
}

func spawnBrokerProcess(executablePath: String, arguments: [String], environment: [String: String]) throws {
    let args = [executablePath] + arguments
    var cArgs = args.map { strdup($0) }
    cArgs.append(nil)
    defer {
        for ptr in cArgs {
            if let ptr { free(ptr) }
        }
    }

    var envStrings: [String] = []
    for (key, value) in environment {
        envStrings.append("\(key)=\(value)")
    }
    var cEnv = envStrings.map { strdup($0) }
    cEnv.append(nil)
    defer {
        for ptr in cEnv {
            if let ptr { free(ptr) }
        }
    }

    var fileActions: posix_spawn_file_actions_t? = nil
    posix_spawn_file_actions_init(&fileActions)
    defer { posix_spawn_file_actions_destroy(&fileActions) }
    posix_spawn_file_actions_addopen(&fileActions, STDIN_FILENO, "/dev/null", O_RDONLY, 0)
    posix_spawn_file_actions_addopen(&fileActions, STDOUT_FILENO, "/dev/null", O_WRONLY, 0)
    posix_spawn_file_actions_addopen(&fileActions, STDERR_FILENO, "/dev/null", O_WRONLY, 0)

    var attrs: posix_spawnattr_t? = nil
    posix_spawnattr_init(&attrs)
    defer { posix_spawnattr_destroy(&attrs) }
    let flags: Int16 = Int16(POSIX_SPAWN_CLOEXEC_DEFAULT)
    posix_spawnattr_setflags(&attrs, flags)

    var pid: pid_t = 0
    let status = posix_spawn(&pid, executablePath, &fileActions, &attrs, &cArgs, &cEnv)
    guard status == 0 else {
        throw CaptureError.setupFailed("failed to spawn capture-helper daemon: \(String(cString: strerror(status)))")
    }

    // Reap the spawned daemon if it exits early (e.g. lost a startup race to another daemon).
    let reapQueue = DispatchQueue.global(qos: .utility)
    let source = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: reapQueue)
    source.setEventHandler {
        var childStatus: Int32 = 0
        _ = waitpid(pid, &childStatus, WNOHANG)
        source.cancel()
    }
    source.resume()
}

private func handleBrokerUnavailable(_ config: Config, error: Error) -> Never {
    if config.command == .doctor {
        // Preserve doctor's structured JSON/human report shape with the broker error
        // in window_enumeration without bypassing the broker to contact ScreenCaptureKit.
        let session = SessionIO.direct(config: config)
        Task {
            let code = await runDoctor(config, session: session, brokerError: error)
            exit(code)
        }
        dispatchMain()
    }
    logError(error)
    exit(1)
}
