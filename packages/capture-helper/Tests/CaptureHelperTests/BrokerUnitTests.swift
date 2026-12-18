import Darwin
import Foundation
import XCTest
@testable import capture_helper

final class BrokerUnitTests: XCTestCase {
    func testWireFrameRoundTripOverUnixSocketPair() throws {
        var fds: [Int32] = [-1, -1]
        XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
        defer {
            close(fds[0])
            close(fds[1])
        }

        // Binary payload with NUL bytes, high bytes, and H.264 Annex B start code.
        let binaryPayload = Data([0x00, 0x00, 0x00, 0x01, 0x67, 0xFF, 0x00, 0xFE, 0x0A, 0x0D])
        XCTAssertTrue(BrokerWire.writeFrame(fd: fds[0], type: .stdout, payload: binaryPayload))
        XCTAssertTrue(BrokerWire.writeFrame(fd: fds[0], type: .exit, payload: BrokerWire.encodeInt32Payload(3)))

        BrokerWire.setReceiveTimeout(fds[1], seconds: 2.0)

        let f1 = try BrokerWire.readFrame(fd: fds[1], maxPayloadBytes: 1024)
        XCTAssertEqual(f1.type, .stdout)
        XCTAssertEqual(f1.payload, binaryPayload)

        let f2 = try BrokerWire.readFrame(fd: fds[1], maxPayloadBytes: 1024)
        XCTAssertEqual(f2.type, .exit)
        XCTAssertEqual(BrokerWire.decodeInt32Payload(f2.payload), 3)
    }

    func testWireReadFrameRespectsMonotonicDeadline() throws {
        var fds: [Int32] = [-1, -1]
        XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
        defer {
            close(fds[0])
            close(fds[1])
        }

        // Send only 2 bytes of a 5-byte frame header and stall.
        XCTAssertTrue(writeAllFD(fds[0], data: Data([BrokerFrameType.hello.rawValue, 0x00])))
        let started = Date()
        let deadline = DispatchTime.now() + 0.15
        XCTAssertThrowsError(try BrokerWire.readFrame(fd: fds[1], maxPayloadBytes: 1024, deadline: deadline))
        XCTAssertLessThan(Date().timeIntervalSince(started), 1.5)
    }

    func testUnixSocketPathLengthGuardRejectsOverlongPaths() {
        let tooLong = "/tmp/" + String(repeating: "a", count: 120) + ".sock"
        XCTAssertThrowsError(try BrokerWire.makeUnixAddress(path: tooLong))
    }

    func testSessionIOResolvesRelativePathsAndBuffersChunkedStdin() async {
        let outBox = LockedData()
        let errBox = LockedData()
        let session = SessionIO(
            config: Config(),
            cwd: "/tmp/client-workdir",
            environment: [:],
            executablePath: "/usr/local/bin/capture-helper",
            isBrokerSession: true,
            stdoutHandler: { outBox.append($0) },
            stderrHandler: { errBox.append($0) }
        )

        XCTAssertEqual(session.resolveURL(for: "sub/out.mp4").path, "/tmp/client-workdir/sub/out.mp4")
        XCTAssertEqual(session.resolveURL(for: "/var/tmp/abs.mp4").path, "/var/tmp/abs.mp4")

        // Feed chunked lines with CRLF and LF split across writes.
        session.feedStdinData(Data("snap".utf8))
        session.feedStdinData(Data("shot a.png\r\nstop\nsnapshot b".utf8))
        session.finishStdin()

        let first = await session.nextStdinLine()
        let second = await session.nextStdinLine()
        let remaining = session.drainBufferedStdinLines()
        let eof = await session.nextStdinLine()

        XCTAssertEqual(first, "snapshot a.png")
        XCTAssertEqual(second, "stop")
        XCTAssertEqual(remaining, ["snapshot b"])
        XCTAssertNil(eof)

        session.writeString("hello")
        session.log("info", "ok")
        XCTAssertEqual(String(data: outBox.data, encoding: .utf8), "hello")
        XCTAssertTrue(String(data: errBox.data, encoding: .utf8)?.contains("\"msg\":\"ok\"") == true)
    }

    func testSessionIOCancelIsIdempotentAndInvokesLateHandlersImmediately() {
        let session = SessionIO(
            config: Config(),
            cwd: "/tmp",
            environment: [:],
            executablePath: "/usr/local/bin/capture-helper",
            isBrokerSession: true,
            stdoutHandler: { _ in },
            stderrHandler: { _ in }
        )

        var count = 0
        session.onCancel { count += 1 }
        session.cancel()
        session.cancel()
        XCTAssertEqual(count, 1)

        var lateCalled = false
        session.onCancel { lateCalled = true }
        XCTAssertTrue(lateCalled)
    }

    func testValidateAndUnlinkStaleSocketRefusesNonSocketsAndUnlinksOwnedSocket() throws {
        let shortId = String(UUID().uuidString.prefix(8))
        let baseDir = URL(fileURLWithPath: "/tmp/ch-unit-\(getuid())-\(shortId)")
        try FileManager.default.createDirectory(at: baseDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: baseDir) }

        // Regular file must not be unlinked.
        let regularFile = baseDir.appendingPathComponent("regular").path
        try Data("keep".utf8).write(to: URL(fileURLWithPath: regularFile))
        XCTAssertThrowsError(try validateAndUnlinkStaleSocket(at: regularFile))
        XCTAssertTrue(FileManager.default.fileExists(atPath: regularFile))

        // Directory must not be unlinked.
        let subDir = baseDir.appendingPathComponent("dir").path
        try FileManager.default.createDirectory(atPath: subDir, withIntermediateDirectories: true)
        XCTAssertThrowsError(try validateAndUnlinkStaleSocket(at: subDir))
        XCTAssertTrue(FileManager.default.fileExists(atPath: subDir))

        // Symlink must not be unlinked.
        let symlinkPath = baseDir.appendingPathComponent("link").path
        try FileManager.default.createSymbolicLink(atPath: symlinkPath, withDestinationPath: regularFile)
        XCTAssertThrowsError(try validateAndUnlinkStaleSocket(at: symlinkPath))
        var st = stat()
        XCTAssertEqual(lstat(symlinkPath, &st), 0)

        // Owned Unix socket IS unlinked cleanly.
        let sockPath = baseDir.appendingPathComponent("stale.sock").path
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(fd, 0)
        var addr = try BrokerWire.makeUnixAddress(path: sockPath)
        let rc = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                Darwin.bind(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        XCTAssertEqual(rc, 0)
        Darwin.close(fd)
        XCTAssertTrue(FileManager.default.fileExists(atPath: sockPath))
        XCTAssertNoThrow(try validateAndUnlinkStaleSocket(at: sockPath))
        XCTAssertFalse(FileManager.default.fileExists(atPath: sockPath))
    }

    func testCaptureLimitsRejectsInvalidParameters() {
        var cfg = Config()
        XCTAssertNoThrow(try CaptureLimits.validate(cfg))

        cfg.maxFps = 0
        XCTAssertThrowsError(try CaptureLimits.validate(cfg))
        cfg.maxFps = Int32.max
        XCTAssertThrowsError(try CaptureLimits.validate(cfg))

        cfg = Config()
        cfg.maxSize = 1
        XCTAssertThrowsError(try CaptureLimits.validate(cfg))
        cfg.maxSize = 100_000
        XCTAssertThrowsError(try CaptureLimits.validate(cfg))

        cfg = Config()
        cfg.durationSeconds = .infinity
        XCTAssertThrowsError(try CaptureLimits.validate(cfg))
        cfg.durationSeconds = -5
        XCTAssertThrowsError(try CaptureLimits.validate(cfg))
    }

    func testSessionIOStdinOverflowCancelsSession() async {
        let errBox = LockedData()
        let session = SessionIO(
            config: Config(),
            cwd: "/tmp",
            environment: [:],
            executablePath: "/usr/local/bin/capture-helper",
            isBrokerSession: true,
            stdoutHandler: { _ in },
            stderrHandler: { errBox.append($0) }
        )

        let oversized = Data(repeating: UInt8(ascii: "x"), count: SessionIO.maxStdinBufferBytes + 64)
        session.feedStdinData(oversized)

        XCTAssertTrue(session.isCancelled)
        let errText = String(data: errBox.data, encoding: .utf8) ?? ""
        XCTAssertTrue(errText.contains("\"stdin_overflow\""), errText)
        let line = await session.nextStdinLine()
        XCTAssertNil(line)
    }

    func testSessionIONextStdinLineWakesOnTaskCancellation() async {
        let session = SessionIO(
            config: Config(),
            cwd: "/tmp",
            environment: [:],
            executablePath: "/usr/local/bin/capture-helper",
            isBrokerSession: true,
            stdoutHandler: { _ in },
            stderrHandler: { _ in }
        )

        let readerTask = Task<String?, Never> {
            await session.nextStdinLine()
        }
        try? await Task.sleep(nanoseconds: 50_000_000)
        readerTask.cancel()
        let result = await readerTask.value
        XCTAssertNil(result)
    }

    func testActiveRecordingPathsReservesCanonicalOutputAndSidecar() throws {
        let shortId = String(UUID().uuidString.prefix(8))
        let outViaTmp = URL(fileURLWithPath: "/tmp/ch-res-\(shortId).mp4")
        let outViaPrivateTmp = URL(fileURLWithPath: "/private/tmp/ch-res-\(shortId).mp4")
        let sidecarPath = URL(fileURLWithPath: "/tmp/ch-res-\(shortId).mp4.timing.json")

        let keys = try ActiveRecordingPaths.reserve(outputURL: outViaTmp)
        defer { ActiveRecordingPaths.release(keys) }

        XCTAssertThrowsError(try ActiveRecordingPaths.reserve(outputURL: outViaPrivateTmp))
        XCTAssertThrowsError(try ActiveRecordingPaths.reserve(outputURL: sidecarPath))

        ActiveRecordingPaths.release(keys)
        let reacquired = try ActiveRecordingPaths.reserve(outputURL: outViaPrivateTmp)
        ActiveRecordingPaths.release(reacquired)
    }

    func testActiveRecordingPathsPreservesSymlinkEntryAndRespectsVolumeCaseSensitivity() throws {
        let shortId = String(UUID().uuidString.prefix(8))
        let baseDir = URL(fileURLWithPath: "/tmp/ch-res-sym-\(getuid())-\(shortId)")
        try FileManager.default.createDirectory(at: baseDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: baseDir) }

        let targetURL = baseDir.appendingPathComponent("target.mp4")
        let linkURL = baseDir.appendingPathComponent("link.mp4")
        try Data("orig".utf8).write(to: targetURL)
        try FileManager.default.createSymbolicLink(atPath: linkURL.path, withDestinationPath: targetURL.path)

        // Reserving the symlink reserves the link's own directory entry, not its target.
        let linkKeys = try ActiveRecordingPaths.reserve(outputURL: linkURL)
        defer { ActiveRecordingPaths.release(linkKeys) }
        let targetKeys = try ActiveRecordingPaths.reserve(outputURL: targetURL)
        ActiveRecordingPaths.release(targetKeys)

        // Check destination volume case-sensitivity.
        let resolvedDir = baseDir.resolvingSymlinksInPath()
        let isCaseSensitive = (try? resolvedDir.resourceValues(forKeys: [.volumeSupportsCaseSensitiveNamesKey]).volumeSupportsCaseSensitiveNames) ?? true
        let upperURL = baseDir.appendingPathComponent("MixedCase.mp4")
        let lowerURL = baseDir.appendingPathComponent("mixedcase.mp4")
        let upperKeys = try ActiveRecordingPaths.reserve(outputURL: upperURL)
        defer { ActiveRecordingPaths.release(upperKeys) }
        if !isCaseSensitive {
            XCTAssertThrowsError(try ActiveRecordingPaths.reserve(outputURL: lowerURL))
        } else {
            let lowerKeys = try ActiveRecordingPaths.reserve(outputURL: lowerURL)
            ActiveRecordingPaths.release(lowerKeys)
        }
    }

    func testSessionIOEmptyLineFloodTriggersStdinOverflow() async {
        let errBox = LockedData()
        let session = SessionIO(
            config: Config(),
            cwd: "/tmp",
            environment: [:],
            executablePath: "/usr/local/bin/capture-helper",
            isBrokerSession: true,
            stdoutHandler: { _ in },
            stderrHandler: { errBox.append($0) }
        )

        let chunk = Data(repeating: 0x0A, count: 64 * 1024)
        var fed = 0
        while fed <= SessionIO.maxStdinBufferBytes + 64 * 1024 && !session.isCancelled {
            session.feedStdinData(chunk)
            fed += chunk.count
        }

        XCTAssertTrue(session.isCancelled)
        let errText = String(data: errBox.data, encoding: .utf8) ?? ""
        XCTAssertTrue(errText.contains("\"stdin_overflow\""), errText)
        let line = await session.nextStdinLine()
        XCTAssertNil(line)
    }

    func testDirectSessionIOCancelsOnStdoutBrokenPipe() throws {
        signal(SIGPIPE, SIG_IGN)
        var fds: [Int32] = [-1, -1]
        XCTAssertEqual(pipe(&fds), 0)
        // Close read end immediately so writing to fds[1] triggers EPIPE.
        close(fds[0])
        defer { close(fds[1]) }

        let session = SessionIO.direct(config: Config(), stdoutFD: fds[1], stderrFD: STDERR_FILENO)
        let cancelled = expectation(description: "session cancelled on stdout EPIPE")
        session.onCancel { cancelled.fulfill() }

        session.writeStdout(Data("trigger-epipe".utf8))
        wait(for: [cancelled], timeout: 2.0)
        XCTAssertTrue(session.isCancelled)
    }

    func testWithAsyncTimeoutThrowsPromptlyWhenOperationStalls() async {
        let started = Date()
        do {
            let _: Int = try await withAsyncTimeout(
                seconds: 0.1,
                timeoutError: { CaptureError.windowServerUnavailable("simulated SCK timeout") },
                operation: {
                    await withCheckedContinuation { (_: CheckedContinuation<Int, Never>) in
                        // Intentionally never resumed, matching a hung SCShareableContent completion handler.
                    }
                }
            )
            XCTFail("expected timeout error")
        } catch let error as CaptureError {
            XCTAssertEqual(error.code, DoctorCode.windowServerUnavailable)
            XCTAssertTrue(error.description.contains("simulated SCK timeout"))
        } catch {
            XCTFail("unexpected error type: \(error)")
        }
        XCTAssertLessThan(Date().timeIntervalSince(started), 1.5)
    }

    func testWithAsyncTimeoutReturnsValueWhenOperationCompletesInTime() async throws {
        let value = try await withAsyncTimeout(
            seconds: 1.0,
            timeoutError: { CaptureError.windowServerUnavailable("should not time out") },
            operation: { 42 }
        )
        XCTAssertEqual(value, 42)
    }

    func testWindowServerUnavailableClassifiesToDoctorCode() {
        let error = CaptureError.windowServerUnavailable("WindowServer unavailable")
        XCTAssertEqual(error.code, DoctorCode.windowServerUnavailable)
        XCTAssertEqual(errorCode(for: error), "window_server_unavailable")
        let classification = classifyWindowEnumerationError(error)
        XCTAssertEqual(classification.code, DoctorCode.windowServerUnavailable)
        XCTAssertEqual(classification.message, "WindowServer unavailable")
    }

    func testCanHostBrokerSessionHonorsHeadlessGuardAndOverride() {
        let headlessEnv = ["CAPTURE_HELPER_TEST_NO_WINDOW_SERVER": "1"]
        XCTAssertFalse(hasWindowServerSession(environment: headlessEnv))
        XCTAssertFalse(canHostBrokerSession(environment: headlessEnv))

        var allowedEnv = headlessEnv
        allowedEnv["CAPTURE_HELPER_ALLOW_HEADLESS_BROKER"] = "1"
        XCTAssertFalse(hasWindowServerSession(environment: allowedEnv))
        XCTAssertTrue(canHostBrokerSession(environment: allowedEnv))
    }

    func testGracefulSignalGateDebouncesDuplicateAndEscalatesDeliberateSecondSignal() {
        let gate = GracefulSignalGate(duplicateDebounceNanoseconds: 500_000_000)
        let t0: UInt64 = 10_000_000_000

        XCTAssertEqual(gate.receive(nowUptimeNanoseconds: t0), .graceful)
        XCTAssertEqual(gate.receive(nowUptimeNanoseconds: t0), .ignoreDuplicate)
        XCTAssertEqual(gate.receive(nowUptimeNanoseconds: t0 + 10_000_000), .ignoreDuplicate)
        XCTAssertEqual(gate.receive(nowUptimeNanoseconds: t0 + 499_999_999), .ignoreDuplicate)
        XCTAssertEqual(gate.receive(nowUptimeNanoseconds: t0 + 500_000_000), .forceExit)
        XCTAssertEqual(gate.receive(nowUptimeNanoseconds: t0 + 1_000_000_000), .forceExit)
    }

    func testBrokerHelloDecodesLegacyAndExtendedHealthFields() throws {
        let legacyJSON = Data("{\"protocolVersion\":1,\"brokerVersion\":\"0.4.2\",\"brokerPid\":42}".utf8)
        let legacy = try JSONDecoder().decode(BrokerHello.self, from: legacyJSON)
        XCTAssertEqual(legacy.protocolVersion, 1)
        XCTAssertEqual(legacy.brokerVersion, "0.4.2")
        XCTAssertEqual(legacy.brokerPid, 42)
        XCTAssertNil(legacy.brokerStartedAtUnixSeconds)
        XCTAssertNil(legacy.activeSessionCount)

        let extended = BrokerHello(
            protocolVersion: 1,
            brokerVersion: "0.4.2",
            brokerPid: 99,
            brokerStartedAtUnixSeconds: 1_700_000_000,
            activeSessionCount: 2
        )
        let roundTrip = try JSONDecoder().decode(BrokerHello.self, from: try JSONEncoder().encode(extended))
        XCTAssertEqual(roundTrip.brokerPid, 99)
        XCTAssertEqual(roundTrip.brokerStartedAtUnixSeconds, 1_700_000_000)
        XCTAssertEqual(roundTrip.activeSessionCount, 2)
    }

    func testCaptureAccessLockMarkersPreserveBrokerSocketParsing() {
        let broker = CaptureAccess.brokerMarker(
            pid: 1234,
            startedAtUnixSeconds: 1_700_000_123,
            socketPath: "/tmp/capture-helper-501.sock"
        )
        XCTAssertEqual(broker, "broker pid=1234 started=1700000123 socket=/tmp/capture-helper-501.sock\n")
        XCTAssertTrue(broker.hasPrefix("broker "))
        let range = broker.range(of: "socket=")
        XCTAssertNotNil(range)
        if let range {
            XCTAssertEqual(
                String(broker[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines),
                "/tmp/capture-helper-501.sock"
            )
        }

        let direct = CaptureAccess.directMarker(
            pid: 5678,
            command: .capture,
            startedAtUnixSeconds: 1_700_000_456
        )
        XCTAssertEqual(direct, "direct pid=5678 command=capture started=1700000456\n")
        XCTAssertFalse(direct.hasPrefix("broker "))
    }
}

private final class LockedData: @unchecked Sendable {
    private let lock = NSLock()
    private var storage = Data()

    var data: Data {
        lock.withLock { storage }
    }

    func append(_ chunk: Data) {
        lock.withLock { storage.append(chunk) }
    }
}
