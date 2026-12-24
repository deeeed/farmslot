import Darwin
import Foundation

/// Pairs broker answers with forwarded request lines. Answers must arrive in request order with the
/// matching id; anything else means the connection can no longer be trusted.
final class ServeRelay: @unchecked Sendable {
    struct ProtocolViolation: Error {
        let message: String
    }

    private enum Pending {
        case forwarded(ServeID?)
        /// Rejected before forwarding; held back until earlier requests are answered.
        case answered(Data)
    }

    private let condition = NSCondition()
    private let window: Int
    private let output: (Data) -> Bool
    private var intake: [ServeLine] = []
    private var pending: [Pending] = []
    private var sawHello = false
    private var closed = false
    private var closedFatally = false
    private var outputFailed = false
    private var blockedOnWindow = false
    /// Its own lock: a signal must stop the relay even while a stdout write holds `condition`.
    private let stopLock = NSLock()
    private var stopRequested = false

    init(window: Int = ServeProtocol.clientWindow, output: @escaping (Data) -> Bool) {
        self.window = window
        self.output = output
    }

    var isDrained: Bool { condition.withLock { pending.isEmpty && intake.isEmpty } }
    var didOutputFail: Bool { condition.withLock { outputFailed } }

    var isBlockedOnWindow: Bool { condition.withLock { blockedOnWindow } }
    private var isStopping: Bool { stopLock.withLock { stopRequested } }

    /// From here on no request is taken in and no answer is passed on; `close` answers the rest.
    func requestStop() {
        stopLock.withLock { stopRequested = true }
    }

    /// Takes in the lines `read` returns. Reading happens under the relay's lock, and not at all once
    /// it stopped, so every line taken from stdin is answered. `read` must not block.
    func offer(_ read: () -> [ServeLine]) -> Bool {
        condition.withLock {
            guard !closed && !isStopping else { return false }
            intake.append(contentsOf: read())
            return true
        }
    }

    /// Next offered line to forward; nil when none is left or the relay stopped. Blocks while the
    /// window is full, which stops the caller from reading more stdin.
    func nextForward() -> Data? {
        condition.withLock {
            while !closed && !isStopping && !outputFailed && !intake.isEmpty {
                if pending.count >= window {
                    blockedOnWindow = true
                    condition.wait()
                    blockedOnWindow = false
                    continue
                }
                let line = intake.removeFirst()
                guard case .line(var data) = line else {
                    pending.append(.answered(serveFailureLine(ServeLine.oversizedRejection)))
                    flushAnsweredLocked()
                    continue
                }
                pending.append(.forwarded(Self.requestID(line)))
                data.append(0x0A)
                return data
            }
            return nil
        }
    }

    func receive(_ line: Data) throws {
        guard line.last == 0x0A, line.firstIndex(of: 0x0A) == line.index(before: line.endIndex),
              let answer = try? JSONDecoder().decode(ServeBrokerLine.self, from: line) else {
            throw ProtocolViolation(message: "broker sent a malformed line")
        }
        try condition.withLock {
            guard !closed && !isStopping else { return }
            switch answer {
            case .hello(let name) where !sawHello && name == ServeProtocol.capability:
                sawHello = true
                writeLocked(line)
                flushAnsweredLocked()
            case .response(let id) where sawHello:
                guard case .forwarded(let expected)? = pending.first else {
                    throw ProtocolViolation(message: "broker answered a request that was not pending")
                }
                guard id == expected else {
                    throw ProtocolViolation(message: "broker answered with an unexpected request id")
                }
                writeLocked(line)
                pending.removeFirst()
                flushAnsweredLocked()
                condition.broadcast()
            default:
                throw ProtocolViolation(message: "broker sent an unexpected line")
            }
        }
    }

    /// Answers every pending request with the error, then optionally ends the stream with a fatal line.
    func close(code: String, message: String, fatal: Bool) {
        condition.withLock {
            guard !closed else { return }
            closed = true
            closedFatally = fatal
            for entry in pending {
                switch entry {
                case .forwarded(let id):
                    writeLocked(serveFailureLine(id: id, error: ["code": code, "message": message]))
                case .answered(let line):
                    writeLocked(line)
                }
            }
            for line in intake {
                let isOversized = line == .oversized
                writeLocked(isOversized
                    ? serveFailureLine(ServeLine.oversizedRejection)
                    : serveFailureLine(id: Self.requestID(line), error: ["code": code, "message": message]))
            }
            pending = []
            intake = []
            if fatal { writeLocked(serveFatalLine(code: code, message: message)) }
            condition.broadcast()
        }
    }

    /// Answers what is left once the broker connection ended, and returns the exit status. Only a
    /// signal, or an EOF whose requests were all answered, is a clean end.
    func finish(inputEnded: Bool, brokerExit: Int32?, detail: String) -> Int32 {
        if isStopping {
            close(code: "cancelled", message: "serve was stopped by a signal", fatal: false)
            // A fatal close that came first stands: its line is already on stdout.
            return condition.withLock { closedFatally } ? 1 : 0
        }
        if inputEnded && brokerExit == 0 && isDrained { return 0 }
        close(
            code: "broker_disconnected",
            message: "capture-helper broker connection was lost (\(detail)); start a new serve process to reconnect",
            fatal: true
        )
        return 1
    }

    private func flushAnsweredLocked() {
        guard sawHello else { return }
        while case .answered(let line)? = pending.first {
            writeLocked(line)
            pending.removeFirst()
            condition.broadcast()
        }
    }

    private func writeLocked(_ line: Data) {
        if !outputFailed && !output(line) {
            outputFailed = true
            condition.broadcast()
        }
    }

    private static func requestID(_ line: ServeLine) -> ServeID? {
        guard case .line(let data) = line else { return nil }
        switch ServeRequest.parse(data) {
        case .success(let request): return request.id
        case .failure(let rejection): return rejection.id
        }
    }
}

/// Connects (starting a broker only here, before `hello`) and relays until EOF, signal or failure.
/// A lost broker ends the process: it never reconnects or respawns.
func runServeClient(_ config: Config) -> Never {
    signal(SIGPIPE, SIG_IGN)
    let environment = ProcessInfo.processInfo.environment
    guard !BrokerConfig.brokerDisabled(environment: environment) else {
        failServeStartup(CaptureError.setupFailed("serve requires the broker; unset CAPTURE_HELPER_NO_BROKER"))
    }

    let socketPath = BrokerConfig.socketPath(explicit: config.socketPath, environment: environment)
    let fd: Int32
    switch connectOrSpawnBroker(socketPath: socketPath, environment: environment) {
    case .connected(let connected, let hello):
        guard hello.protocolVersion == BrokerConfig.protocolVersion,
              (hello.capabilities ?? []).contains(ServeProtocol.capability) else {
            failServeStartup(
                code: "unsupported_capability",
                message: "running capture-helper broker \(hello.brokerVersion) (pid \(hello.brokerPid)) does not support \(ServeProtocol.capability); other slots may be using it, so wait for it to exit when idle and retry"
            )
        }
        if let error = missingOutputRootsError(config, hello: hello, environment: environment) {
            failServeStartup(error)
        }
        fd = connected
    case .legacyLockBusy:
        failServeStartup(CaptureError.captureBusy(
            "another capture-helper command is using ScreenCaptureKit on this host; wait for it to finish"
        ))
    case .failed(let error):
        failServeStartup(error)
    }

    #if DEBUG
    if let seconds = environment["CAPTURE_HELPER_TEST_SEND_TIMEOUT_SECONDS"].flatMap({ Int($0) }) {
        BrokerWire.configureSocketFD(fd, sendTimeoutSeconds: seconds)
    }
    #endif
    do {
        let request = try encodeBrokerSessionRequest(config, environment: environment)
        guard BrokerWire.writeFrame(fd: fd, type: .request, payload: request) else {
            throw CaptureError.setupFailed("failed to send session request to capture-helper broker")
        }
    } catch {
        failServeStartup(error)
    }
    ServeClient(fd: fd).run()
}

private func failServeStartup(_ error: Error) -> Never {
    failServeStartup(code: errorCode(for: error), message: "\(error)")
}

private func failServeStartup(code: String, message: String) -> Never {
    _ = writeAllFD(STDOUT_FILENO, data: serveFatalLine(code: code, message: message))
    logErrorMessage(code: code, message: message)
    exit(1)
}

private final class ServeClient: @unchecked Sendable {
    private let fd: Int32
    private let sendLock = NSLock()
    private let relay = ServeRelay(output: { writeAllFD(STDOUT_FILENO, data: $0) })
    private let stateLock = NSLock()
    private var inputEnded = false

    init(fd: Int32) {
        self.fd = fd
    }

    func run() -> Never {
        installSignalHandlers()
        Thread.detachNewThread { [self] in pumpStdin() }

        var deadline: DispatchTime? = .now() + 5
        while true {
            let frame: BrokerFrame
            do {
                frame = try BrokerWire.readFrame(
                    fd: fd,
                    maxPayloadBytes: ServeProtocol.maxResponseBytes,
                    deadline: deadline
                )
            } catch {
                finish(brokerExit: nil, detail: "\(error)")
            }
            switch frame.type {
            case .stdout:
                do {
                    try relay.receive(frame.payload)
                } catch {
                    let message = (error as? ServeRelay.ProtocolViolation)?.message ?? "\(error)"
                    relay.close(code: "broker_protocol_error", message: message, fatal: true)
                    leave(1)
                }
                if relay.didOutputFail { leave(1) }
                if deadline != nil {
                    deadline = nil
                    BrokerWire.setReceiveTimeout(fd, seconds: nil)
                }
            case .stderr:
                _ = writeAllFD(STDERR_FILENO, data: frame.payload)
            case .exit:
                finish(brokerExit: BrokerWire.decodeInt32Payload(frame.payload), detail: "session ended")
            default:
                relay.close(code: "broker_protocol_error", message: "broker sent an unexpected frame", fatal: true)
                leave(1)
            }
        }
    }

    private func finish(brokerExit: Int32?, detail: String) -> Never {
        let ended = stateLock.withLock { inputEnded }
        leave(relay.finish(inputEnded: ended, brokerExit: brokerExit, detail: detail))
    }

    private func leave(_ code: Int32) -> Never {
        _ = Darwin.shutdown(fd, SHUT_RDWR)
        exit(code)
    }

    private func send(_ type: BrokerFrameType, _ payload: Data = Data()) -> Bool {
        sendLock.withLock { BrokerWire.writeFrame(fd: fd, type: type, payload: payload) }
    }

    /// The run loop owns every exit: when the broker or stdout stops taking data, shutting the socket
    /// down wakes it. A failed write alone would not, since a stalled broker keeps its end open.
    private func pumpStdin() {
        var splitter = ServeLineSplitter()
        var buffer = [UInt8](repeating: 0, count: 16 * 1024)
        while true {
            var poller = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
            if poll(&poller, 1, -1) < 0 {
                if errno == EINTR { continue }
                if errno == EAGAIN {
                    usleep(10_000)
                    continue
                }
                return failInput(errno)
            }
            // The read runs under the relay's lock and must not block. It cannot: poll reported data, an
            // end or an error, or POLLNVAL for a closed descriptor, a directory or /dev/null.
            var count = 0
            var readError: Int32 = 0
            let accepted = relay.offer {
                count = Darwin.read(STDIN_FILENO, &buffer, buffer.count)
                if count < 0 {
                    readError = errno
                    return []
                }
                return count > 0 ? splitter.feed(Data(buffer.prefix(count))) : [splitter.finish()].compactMap { $0 }
            }
            guard accepted else { return }
            if count < 0 {
                if readError == EINTR || readError == EAGAIN { continue }
                return failInput(readError)
            }
            var sent = true
            while sent, let data = relay.nextForward() { sent = send(.stdin, data) }
            if sent && count <= 0 {
                stateLock.withLock { inputEnded = true }
                sent = send(.stdinEOF)
            }
            if !sent || relay.didOutputFail { _ = Darwin.shutdown(fd, SHUT_RDWR) }
            if !sent || count <= 0 { return }
        }
    }

    /// A failed read is not an EOF: a half-received line must not run as a request.
    private func failInput(_ error: Int32) {
        relay.close(code: "input_failed", message: "cannot read stdin: \(String(cString: strerror(error)))", fatal: true)
        _ = Darwin.shutdown(fd, SHUT_RDWR)
    }

    private func installSignalHandlers() {
        let gate = GracefulSignalGate()
        let queue = DispatchQueue(label: "serve-signals")
        let sources = [SIGINT, SIGTERM].map { sig in
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: queue)
            source.setEventHandler { [self] in
                switch gate.receive() {
                case .graceful: stop(sig)
                case .ignoreDuplicate: break
                case .forceExit: Darwin._exit(128 + sig)
                }
            }
            source.resume()
            return source
        }
        ProcessSignalStore.retain(sources)
    }

    private func stop(_ sig: Int32) {
        relay.requestStop()
        // Off the signal queue: neither a full socket nor a full stdout may delay a forced exit.
        DispatchQueue.global(qos: .userInitiated).async { [self] in
            relay.close(code: "cancelled", message: "serve was stopped by a signal", fatal: false)
        }
        DispatchQueue.global(qos: .userInitiated).async { [self] in
            _ = send(.signal, BrokerWire.encodeInt32Payload(sig))
        }
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 2) { [self] in
            relay.close(code: "cancelled", message: "serve was stopped by a signal", fatal: false)
            Darwin._exit(128 + sig)
        }
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 3) {
            Darwin._exit(128 + sig)
        }
    }
}
