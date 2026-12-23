import Darwin
import Foundation
import XCTest
@testable import capture_helper

/// Drives the real binary: `serve` over its broker's Unix socket, and that socket directly. Window
/// enumeration and `screencapture` are replaced through DEBUG hooks, so no permission is needed.
final class ServeBrokerTests: XCTestCase {
    private typealias JSON = [String: Any]

    private var dir: URL!
    private var socketPath = ""
    private var environment: [String: String] = [:]

    override func setUpWithError() throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("ch-serve-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        socketPath = "/tmp/ch-serve-\(getuid())-\(UUID().uuidString.prefix(8)).sock"
        environment = ProcessInfo.processInfo.environment
        environment.removeValue(forKey: "CAPTURE_HELPER_NO_BROKER")
        environment["CAPTURE_HELPER_TEST_ACCESS_PATH"] = path("access.lock")
        environment["CAPTURE_HELPER_TEST_SOCKET_PATH"] = socketPath
        environment["CAPTURE_HELPER_IDLE_TIMEOUT"] = "0.3"
        environment["CAPTURE_HELPER_ALLOW_HEADLESS_BROKER"] = "1"
        environment["CAPTURE_HELPER_TEST_WINDOWS_FILE"] = path("windows.json")
        try writeWindows(["first"])
        // Each run writes a new counter value, so two captures can never produce the same file.
        try installScreencapture("""
        n=$(($(cat "$STATE/count" 2>/dev/null || echo 0) + 1)); echo $n > "$STATE/count"; printf 'frame-%s' $n > "$3"
        """)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(atPath: socketPath)
        try? FileManager.default.removeItem(at: dir)
    }

    // MARK: - Fixtures

    private func path(_ name: String) -> String { dir.appendingPathComponent(name).path }

    private func writeWindows(_ titles: [String]) throws {
        let windows = titles.enumerated().map { index, title -> JSON in
            ["id": index + 1, "title": title, "app": "Sim", "pid": 100 + index, "width": 300, "height": 300, "layer": 0, "onScreen": true]
        }
        try JSONSerialization.data(withJSONObject: windows).write(to: URL(fileURLWithPath: path("windows.json")))
    }

    private func installScreencapture(_ body: String) throws {
        let script = path("screencapture.sh")
        try """
        #!/bin/bash
        STATE='\(dir.path)'
        # Like the real tool: hidden names are refused with exit status 0.
        case "$(basename "$3")" in .*) echo 'cannot write file to intended destination' >&2; exit 0;; esac
        \(body)

        """.write(toFile: script, atomically: true, encoding: .utf8)
        XCTAssertEqual(chmod(script, 0o755), 0)
        environment["CAPTURE_HELPER_TEST_SCREENCAPTURE_PATH"] = script
    }

    private func helperURL() -> URL {
        if let override = ProcessInfo.processInfo.environment["CAPTURE_HELPER_TEST_BINARY"], !override.isEmpty {
            return URL(fileURLWithPath: override)
        }
        return URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent(".build/debug/capture-helper")
    }

    private func waitUntil(_ what: String, timeout: TimeInterval = 5, _ predicate: () -> Bool) throws {
        let deadline = Date().addingTimeInterval(timeout)
        while !predicate() {
            guard Date() < deadline else {
                throw NSError(domain: "ServeBrokerTests", code: 1, userInfo: [NSLocalizedDescriptionKey: "timed out: \(what)"])
            }
            Thread.sleep(forTimeInterval: 0.01)
        }
    }

    /// Reads bytes with a deadline; nil on EOF.
    private static func readLine(fd: Int32, buffer: inout Data, timeout: TimeInterval = 5) throws -> JSON? {
        let deadline = Date().addingTimeInterval(timeout)
        var chunk = [UInt8](repeating: 0, count: 64 * 1024)
        while true {
            if let newline = buffer.firstIndex(of: 0x0A) {
                let line = Data(buffer[buffer.startIndex..<newline])
                buffer = Data(buffer[buffer.index(after: newline)...])
                return try XCTUnwrap(try JSONSerialization.jsonObject(with: line) as? JSON)
            }
            var poller = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            guard poll(&poller, 1, Int32(max(0, deadline.timeIntervalSinceNow) * 1000)) > 0 else {
                throw NSError(domain: "ServeBrokerTests", code: 2, userInfo: [NSLocalizedDescriptionKey: "no line within \(timeout)s"])
            }
            let count = read(fd, &chunk, chunk.count)
            if count <= 0 { return nil }
            buffer.append(contentsOf: chunk.prefix(count))
        }
    }

    private final class Serve {
        let process = Process()
        let stdin = Pipe()
        let stdout = Pipe()
        private var buffer = Data()

        func send(_ text: String) { stdin.fileHandleForWriting.write(Data((text + "\n").utf8)) }
        func closeInput() { try? stdin.fileHandleForWriting.close() }
        func next() throws -> JSON? { try ServeBrokerTests.readLine(fd: stdout.fileHandleForReading.fileDescriptor, buffer: &buffer) }
        func rest() throws -> [JSON] {
            var lines: [JSON] = []
            while let line = try next() { lines.append(line) }
            return lines
        }
    }

    private func startServe(_ arguments: [String] = [], stdin: FileHandle? = nil) throws -> Serve {
        signal(SIGPIPE, SIG_IGN)
        let serve = Serve()
        serve.process.executableURL = helperURL()
        serve.process.arguments = ["serve"] + arguments
        serve.process.environment = environment
        serve.process.standardInput = stdin ?? serve.stdin
        serve.process.standardOutput = serve.stdout
        serve.process.standardError = FileHandle.nullDevice
        try serve.process.run()
        let process = serve.process
        addTeardownBlock {
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
            process.waitUntilExit()
        }
        return serve
    }

    private func assertExit(_ serve: Serve, _ status: Int32, line: UInt = #line) throws {
        try waitUntil("serve exit") { !serve.process.isRunning }
        XCTAssertEqual(serve.process.terminationReason, .exit, line: line)
        XCTAssertEqual(serve.process.terminationStatus, status, line: line)
    }

    private func assertBrokerGone() throws {
        try waitUntil("broker idle exit") {
            !FileManager.default.fileExists(atPath: socketPath)
                && CaptureAccess.probeLockState(environment: environment) == .free
        }
    }

    private func code(_ line: JSON?) -> String? { (line?["error"] as? JSON)?["code"] as? String }
    private func result(_ line: JSON?) throws -> JSON { try XCTUnwrap(line?["result"] as? JSON, "\(String(describing: line))") }
    private func snapshot(_ id: Int, _ name: String) -> String {
        #"{"id":\#(id),"op":"snapshot","params":{"windowId":1,"output":"\#(path(name))"}}"#
    }

    // MARK: - serve

    func testVersionAdvertisesServeCapability() throws {
        let process = Process()
        let out = Pipe()
        process.executableURL = helperURL()
        process.arguments = ["version", "--json"]
        process.standardOutput = out
        try process.run()
        let data = out.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        let version = try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? JSON)
        XCTAssertTrue(try XCTUnwrap(version["capabilities"] as? [String]).contains("serve_ndjson_v1"))
    }

    func testAnswersManyRequestsFreshOverOneConnectionAndExitsOnEOF() throws {
        let serve = try startServe()
        let hello = try XCTUnwrap(try serve.next())
        XCTAssertEqual(hello["type"] as? String, "hello")
        XCTAssertEqual(hello["protocol"] as? String, "serve_ndjson_v1")
        let brokerPid = try XCTUnwrap(hello["brokerPid"] as? Int)
        XCTAssertNotEqual(brokerPid, Int(serve.process.processIdentifier))

        serve.send(#"{"id":1,"op":"list"}"#)
        XCTAssertEqual(try result(try serve.next())["count"] as? Int, 1)
        try writeWindows(["first", "second"])
        serve.send(#"{"id":2,"op":"list"}"#)
        XCTAssertEqual(try result(try serve.next())["count"] as? Int, 2, "windows are enumerated again per request")

        serve.send(#"{"id":"r","op":"resolve","params":{"windowName":"second"}}"#)
        let resolved = try serve.next()
        XCTAssertEqual(resolved?["id"] as? String, "r")
        XCTAssertEqual((try result(resolved)["selected"] as? JSON)?["id"] as? Int, 2)
        serve.send(#"{"id":4,"op":"resolve","params":{"windowId":99}}"#)
        XCTAssertEqual(code(try serve.next()), "window_not_found")

        for frame in 1...3 {
            serve.send(snapshot(10 + frame, "shots/same.png"))
            let shot = try serve.next()
            XCTAssertEqual(shot?["id"] as? Int, 10 + frame)
            XCTAssertEqual(try result(shot)["bytes"] as? Int, 7)
            XCTAssertEqual(try String(contentsOfFile: path("shots/same.png"), encoding: .utf8), "frame-\(frame)")
        }
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: path("shots")), ["same.png"], "no staged file is left")

        serve.closeInput()
        XCTAssertNil(try serve.next())
        try assertExit(serve, 0)
        try assertBrokerGone()
    }

    func testSnapshotThatWritesNothingFailsInsteadOfReturningTheOldImage() throws {
        try installScreencapture("echo 'could not create image' >&2; exit 0")
        try "stale".write(toFile: path("old.png"), atomically: true, encoding: .utf8)
        let serve = try startServe()
        _ = try serve.next()
        serve.send(snapshot(1, "old.png"))
        let answer = try serve.next()
        XCTAssertEqual(answer?["ok"] as? Bool, false)
        XCTAssertEqual(code(answer), "snapshot_failed")
        XCTAssertEqual(try String(contentsOfFile: path("old.png"), encoding: .utf8), "stale")
    }

    func testSnapshotOutsideTheOutputRootsIsRefusedPerRequest() throws {
        environment[OutputRoots.environmentKey] = "[\"\(path("allowed"))\"]"
        try FileManager.default.createDirectory(atPath: path("allowed"), withIntermediateDirectories: true)
        let serve = try startServe()
        _ = try serve.next()
        serve.send(snapshot(1, "outside.png"))
        serve.send(snapshot(2, "allowed/a.png"))
        XCTAssertEqual(code(try serve.next()), "output_not_allowed")
        XCTAssertEqual(try serve.next()?["ok"] as? Bool, true)
        XCTAssertFalse(FileManager.default.fileExists(atPath: path("outside.png")))
    }

    func testRejectsBadLinesInOrderAndKeepsServing() throws {
        let serve = try startServe()
        _ = try serve.next()
        serve.send("nope")
        serve.send(#"{"id":2,"op":"record"}"#)
        serve.send(#"{"id":3,"op":"snapshot","params":{"windowId":1}}"#)
        serve.send(#"{"id":4,"op":"list","params":{"appName":"\#(String(repeating: "x", count: ServeProtocol.maxRequestBytes))"}}"#)
        serve.send(#"{"id":5,"op":"list"}"#)
        serve.closeInput()
        let lines = try serve.rest()
        XCTAssertEqual(lines.map { code($0) }, ["invalid_json", "unknown_op", "invalid_params", "request_too_large", nil])
        XCTAssertEqual(lines.map { $0["id"] as? Int }, [nil, 2, 3, nil, 5])
        XCTAssertEqual(lines.last?["ok"] as? Bool, true)
        try assertExit(serve, 0)
    }

    func testPipelinedRequestsBeyondTheWindowAreAllAnsweredInOrder() throws {
        let serve = try startServe()
        let count = ServeProtocol.maxOutstandingRequests * 3
        serve.send((1...count).map { #"{"id":\#($0),"op":"list"}"# }.joined(separator: "\n"))
        serve.closeInput()
        let lines = try serve.rest()
        XCTAssertEqual(lines.dropFirst().map { $0["id"] as? Int }, (1...count).map { $0 })
        XCTAssertTrue(lines.dropFirst().allSatisfy { $0["ok"] as? Bool == true })
        try assertExit(serve, 0)
    }

    func testLostBrokerFailsPendingRequestsAndIsNeverRespawned() throws {
        try installScreencapture(#"echo $$ > "$STATE/child"; exec sleep 30"#)
        let serve = try startServe()
        let hello = try serve.next()
        let brokerPid = pid_t(try XCTUnwrap(hello?["brokerPid"] as? Int))
        serve.send(snapshot(1, "a.png"))
        serve.send(#"{"id":2,"op":"list"}"#)
        try waitUntil("screencapture start") { childPid() != nil }
        // A SIGKILLed broker cannot stop its child, so this test does.
        defer { if let child = childPid() { kill(child, SIGKILL) } }
        let lost = Date()
        XCTAssertEqual(kill(brokerPid, SIGKILL), 0)

        let lines = try serve.rest()
        XCTAssertLessThan(Date().timeIntervalSince(lost), 1)
        XCTAssertEqual(lines.map { $0["type"] as? String }, ["response", "response", "fatal"])
        XCTAssertEqual(lines.map { code($0) }, Array(repeating: "broker_disconnected", count: 3))
        XCTAssertEqual(lines.map { $0["id"] as? Int }, [1, 2, nil])
        try assertExit(serve, 1)
        XCTAssertEqual(CaptureAccess.probeLockState(environment: environment), .free, "no new broker took the lock")
    }

    func testBrokerShutdownIsAFailureEvenWhenIdle() throws {
        let serve = try startServe()
        let hello = try serve.next()
        XCTAssertEqual(kill(pid_t(try XCTUnwrap(hello?["brokerPid"] as? Int)), SIGTERM), 0)
        let lines = try serve.rest()
        XCTAssertEqual(lines.map { $0["type"] as? String }, ["fatal"])
        XCTAssertEqual(code(lines.first), "broker_disconnected")
        try assertExit(serve, 1)
        try assertBrokerGone()
    }

    func testSignalsCancelTheRunningSnapshotAndItsChild() throws {
        try installScreencapture(#"echo $$ > "$STATE/child"; exec sleep 30"#)
        for sig in [SIGINT, SIGTERM] {
            try? FileManager.default.removeItem(atPath: path("child"))
            let serve = try startServe()
            _ = try serve.next()
            serve.send(snapshot(1, "a.png"))
            serve.send(#"{"id":2,"op":"list"}"#)
            try waitUntil("screencapture start") { childPid() != nil }
            let child = try XCTUnwrap(childPid())

            XCTAssertEqual(kill(serve.process.processIdentifier, sig), 0)
            let lines = try serve.rest()
            XCTAssertEqual(lines.map { $0["id"] as? Int }, [1, 2])
            XCTAssertEqual(lines.map { code($0) }, ["cancelled", "cancelled"])
            try assertExit(serve, 0)
            try waitUntil("screencapture child exit", timeout: 2) { kill(child, 0) != 0 }
            XCTAssertFalse(FileManager.default.fileExists(atPath: path("a.png")))
            try assertBrokerGone()
        }
    }

    func testKilledClientLeavesNoChildAndTheBrokerExits() throws {
        try installScreencapture(#"echo $$ > "$STATE/child"; exec sleep 30"#)
        let serve = try startServe()
        _ = try serve.next()
        serve.send(snapshot(1, "a.png"))
        try waitUntil("screencapture start") { childPid() != nil }
        let child = try XCTUnwrap(childPid())
        XCTAssertEqual(kill(serve.process.processIdentifier, SIGKILL), 0)
        try waitUntil("screencapture child exit", timeout: 2) { kill(child, 0) != 0 }
        try assertBrokerGone()
    }

    func testRefusesDirectModeAndUnknownArguments() throws {
        let badArgument = try startServe(["--window-id", "1"])
        XCTAssertNil(try badArgument.next())
        try assertExit(badArgument, 2)

        environment["CAPTURE_HELPER_NO_BROKER"] = "1"
        let serve = try startServe()
        let lines = try serve.rest()
        XCTAssertEqual(lines.map { code($0) }, ["setup_failed"])
        XCTAssertEqual(lines.first?["type"] as? String, "fatal")
        try assertExit(serve, 1)
    }

    // MARK: - A broker that misbehaves

    /// Accepts connections on the test socket and counts them; `respond` gets each connection after
    /// its session request arrived.
    private final class FakeBroker: @unchecked Sendable {
        private let lock = NSLock()
        private var count = 0
        private let listenFD: Int32
        var connections: Int { lock.withLock { count } }

        init(path: String, hello: BrokerHello, respond: @escaping (Int32) -> Void) throws {
            listenFD = socket(AF_UNIX, SOCK_STREAM, 0)
            var address = try BrokerWire.makeUnixAddress(path: path)
            let bound = withUnsafePointer(to: &address) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(listenFD, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
            }
            XCTAssertEqual(bound, 0)
            XCTAssertEqual(listen(listenFD, 8), 0)
            let helloData = try JSONEncoder().encode(hello)
            Thread.detachNewThread { [self] in
                while true {
                    let fd = accept(listenFD, nil, nil)
                    guard fd >= 0 else { return }
                    BrokerWire.configureSocketFD(fd)
                    lock.withLock { count += 1 }
                    BrokerWire.writeFrame(fd: fd, type: .hello, payload: helloData)
                    if (try? BrokerWire.readFrame(fd: fd, maxPayloadBytes: 1 << 20)) != nil { respond(fd) }
                    close(fd)
                }
            }
        }

        func stop() { close(listenFD) }
    }

    private func fakeHello(_ capabilities: [String]?) -> BrokerHello {
        BrokerHello(protocolVersion: 1, brokerVersion: "2.1.0", brokerPid: getpid(), capabilities: capabilities)
    }

    func testMismatchedAnswerIdFailsTheConnectionWithoutForwardingIt() throws {
        let broker = try FakeBroker(path: socketPath, hello: fakeHello(BuildInfo.capabilities)) { fd in
            BrokerWire.writeFrame(fd: fd, type: .stdout, payload: jsonLineData(["type": "hello", "protocol": ServeProtocol.capability]))
            _ = try? BrokerWire.readFrame(fd: fd, maxPayloadBytes: 1 << 20)
            BrokerWire.writeFrame(fd: fd, type: .stdout, payload: serveSuccessLine(id: .integer(999), result: [:]))
            _ = try? BrokerWire.readFrame(fd: fd, maxPayloadBytes: 1 << 20)
        }
        defer { broker.stop() }
        let serve = try startServe()
        _ = try serve.next()
        serve.send(#"{"id":1,"op":"list"}"#)
        let lines = try serve.rest()
        XCTAssertEqual(lines.map { $0["id"] as? Int }, [1, nil])
        XCTAssertEqual(lines.map { code($0) }, ["broker_protocol_error", "broker_protocol_error"])
        try assertExit(serve, 1)
    }

    func testDroppedConnectionIsNotRetriedWhileTheSocketStillAccepts() throws {
        let broker = try FakeBroker(path: socketPath, hello: fakeHello(BuildInfo.capabilities)) { fd in
            BrokerWire.writeFrame(fd: fd, type: .stdout, payload: jsonLineData(["type": "hello", "protocol": ServeProtocol.capability]))
            _ = try? BrokerWire.readFrame(fd: fd, maxPayloadBytes: 1 << 20)
        }
        defer { broker.stop() }
        let serve = try startServe()
        _ = try serve.next()
        serve.send(#"{"id":1,"op":"list"}"#)
        XCTAssertEqual(try serve.rest().map { code($0) }, ["broker_disconnected", "broker_disconnected"])
        try assertExit(serve, 1)
        XCTAssertEqual(broker.connections, 1)
    }

    func testStalledBrokerThatStopsReadingEndsTheProcess() throws {
        let release = DispatchSemaphore(value: 0)
        let broker = try FakeBroker(path: socketPath, hello: fakeHello(BuildInfo.capabilities)) { fd in
            BrokerWire.writeFrame(fd: fd, type: .stdout, payload: jsonLineData(["type": "hello", "protocol": ServeProtocol.capability]))
            _ = release.wait(timeout: .now() + 10)
        }
        defer {
            release.signal()
            broker.stop()
        }
        environment["CAPTURE_HELPER_TEST_SEND_TIMEOUT_SECONDS"] = "1"
        let serve = try startServe()
        _ = try serve.next()
        // Larger than the socket buffer, so forwarding blocks until the send timeout.
        serve.send(#"{"id":1,"op":"list","params":{"appName":"\#(String(repeating: "x", count: 60_000))"}}"#)
        XCTAssertEqual(try serve.rest().map { code($0) }, ["broker_disconnected", "broker_disconnected"])
        try assertExit(serve, 1)
    }

    func testUnreadableStdinIsAFailureAndNotAnEOF() throws {
        let directory = open(dir.path, O_RDONLY | O_CLOEXEC)
        XCTAssertGreaterThanOrEqual(directory, 0)
        let serve = try startServe(stdin: FileHandle(fileDescriptor: directory, closeOnDealloc: true))
        XCTAssertEqual(code(try serve.rest().last), "input_failed")
        try assertExit(serve, 1)

        let empty = try startServe(stdin: .nullDevice)
        XCTAssertEqual(try empty.rest().map { $0["type"] as? String }, ["hello"])
        try assertExit(empty, 0)
    }

    func testClosedStdoutEndsAnIdleClientAfterALocalRejection() throws {
        let serve = try startServe()
        _ = try serve.next()
        try serve.stdout.fileHandleForReading.close()
        serve.send(String(repeating: "x", count: ServeProtocol.maxRequestBytes + 1))
        try assertExit(serve, 1)
    }

    func testSnapshotSurvivesAChildThatFillsItsStderrPipe() throws {
        try installScreencapture(#"head -c 1000000 /dev/zero | tr '\0' e >&2; printf ok > "$3""#)
        let serve = try startServe()
        _ = try serve.next()
        serve.send(snapshot(1, "a.png"))
        XCTAssertEqual(try serve.next()?["ok"] as? Bool, true)
    }

    func testBrokerWithoutTheCapabilityIsRefusedBeforeHello() throws {
        let broker = try FakeBroker(path: socketPath, hello: fakeHello(nil)) { _ in }
        defer { broker.stop() }
        let lines = try startServe().rest()
        XCTAssertEqual(lines.map { $0["type"] as? String }, ["fatal"])
        XCTAssertEqual(code(lines.first), "unsupported_capability")
    }

    // MARK: - Broker socket, without the serve client's own checks

    private final class RawSession {
        let fd: Int32
        let hello: BrokerHello
        private var buffer = Data()
        private(set) var exitCode: Int32?

        init(socketPath: String, environment: [String: String]) throws {
            guard case .connected(let fd, let hello) = connectOrSpawnBroker(socketPath: socketPath, environment: environment) else {
                throw NSError(domain: "ServeBrokerTests", code: 3)
            }
            self.fd = fd
            self.hello = hello
            var config = Config()
            config.command = .serve
            BrokerWire.setReceiveTimeout(fd, seconds: 5)
            send(.request, try encodeBrokerSessionRequest(config, environment: environment))
        }

        func send(_ type: BrokerFrameType, _ payload: Data = Data()) {
            BrokerWire.writeFrame(fd: fd, type: type, payload: payload)
        }

        /// Next stdout line; nil once the broker ended the session.
        func next() throws -> JSON? {
            while true {
                let frame: BrokerFrame
                do {
                    frame = try BrokerWire.readFrame(fd: fd, maxPayloadBytes: ServeProtocol.maxResponseBytes)
                } catch BrokerWireError.eof {
                    return nil
                }
                if frame.type == .exit {
                    exitCode = BrokerWire.decodeInt32Payload(frame.payload)
                    return nil
                }
                if frame.type == .stdout {
                    return try JSONSerialization.jsonObject(with: frame.payload) as? JSON
                }
            }
        }
    }

    private func openRawSession() throws -> RawSession {
        let daemon = Process()
        daemon.executableURL = helperURL()
        daemon.arguments = ["daemon", "--socket", socketPath, "--idle-timeout", "0.3"]
        daemon.environment = environment
        daemon.standardError = FileHandle.nullDevice
        try daemon.run()
        addTeardownBlock {
            if daemon.isRunning { kill(daemon.processIdentifier, SIGKILL) }
            daemon.waitUntilExit()
        }
        try waitUntil("broker socket") { CaptureAccess.probeLockState(environment: environment) != .free && FileManager.default.fileExists(atPath: socketPath) }
        let session = try RawSession(socketPath: socketPath, environment: environment)
        XCTAssertEqual(session.hello.capabilities?.contains("serve_ndjson_v1"), true)
        XCTAssertEqual(try session.next()?["type"] as? String, "hello")
        return session
    }

    func testBrokerItselfBoundsLinesAcrossFramesAndRejectsDuplicateIds() throws {
        try installScreencapture("sleep 0.2; printf x > \"$3\"")
        let session = try openRawSession()
        defer { close(session.fd) }
        let half = Data(repeating: UInt8(ascii: "x"), count: ServeProtocol.maxRequestBytes / 2 + 1)
        session.send(.stdin, half)
        session.send(.stdin, half)
        XCTAssertEqual(code(try session.next()), "request_too_large", "reported before any newline")

        session.send(.stdin, Data("tail\n\(snapshot(1, "a.png"))\n{\"id\":1,\"op\":\"list\"}\n".utf8))
        let first = try session.next()
        XCTAssertEqual(first?["ok"] as? Bool, true)
        let duplicate = try session.next()
        XCTAssertEqual(duplicate?["id"] as? Int, 1)
        XCTAssertEqual(code(duplicate), "duplicate_id")
        session.send(.stdin, Data("{\"id\":1,\"op\":\"list\"}\n".utf8))
        XCTAssertEqual(try session.next()?["ok"] as? Bool, true, "an answered id can be used again")

        session.send(.stdinEOF)
        XCTAssertNil(try session.next())
        XCTAssertEqual(session.exitCode, 0)
    }

    func testBrokerEndsASessionThatFloodsRequests() throws {
        // Only the first capture is slow, so the flood arrives while it is unanswered.
        try installScreencapture(#"[ -e "$STATE/ran" ] && exit 1; touch "$STATE/ran"; sleep 0.3; exit 1"#)
        let session = try openRawSession()
        defer { close(session.fd) }
        let flood = (1...(ServeProtocol.maxOutstandingRequests + 1)).map { snapshot($0, "a.png") }.joined(separator: "\n") + "\n"
        for chunk in stride(from: 0, to: flood.utf8.count, by: 32 * 1024) {
            session.send(.stdin, Data(Array(flood.utf8)[chunk..<min(chunk + 32 * 1024, flood.utf8.count)]))
        }
        var last: JSON?
        while let line = try session.next() { last = line }
        XCTAssertEqual(last?["type"] as? String, "fatal")
        XCTAssertEqual(code(last), "too_many_requests")
        XCTAssertEqual(session.exitCode, 1)
    }

    func testBrokerDropsAConnectionThatSendsAnOversizedFrame() throws {
        let session = try openRawSession()
        defer { close(session.fd) }
        session.send(.stdin, Data(repeating: 0x20, count: ServeProtocol.maxInboundFrameBytes + 1))
        while let line = try session.next() { XCTFail("unexpected line \(line)") }
        XCTAssertNotEqual(session.exitCode, 0)
    }

    func testBrokerReleasesDescriptorsAfterRepeatedConnectionsAndSnapshots() throws {
        let session = try openRawSession()
        defer { close(session.fd) }
        func answer(_ id: Int) throws {
            session.send(.stdin, Data((snapshot(id, "a.png") + "\n").utf8))
            XCTAssertEqual(try session.next()?["ok"] as? Bool, true)
        }
        try answer(1)
        let before = openDescriptors(session.hello.brokerPid)
        guard before > 0 else { return XCTFail("cannot inspect the broker's descriptors") }
        for id in 2...10 { try answer(id) }
        for _ in 0..<5 {
            let other = try RawSession(socketPath: socketPath, environment: environment)
            _ = try other.next()
            close(other.fd)
        }
        try waitUntil("descriptors released") { (1...before).contains(openDescriptors(session.hello.brokerPid)) }
        try answer(11)
    }

    private func openDescriptors(_ pid: Int32) -> Int {
        let size = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, nil, 0)
        guard size > 0 else { return 0 }
        var entries = [proc_fdinfo](repeating: proc_fdinfo(), count: Int(size) / MemoryLayout<proc_fdinfo>.stride + 16)
        let used = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, &entries, Int32(entries.count * MemoryLayout<proc_fdinfo>.stride))
        return Int(used) / MemoryLayout<proc_fdinfo>.stride
    }

    private func childPid() -> pid_t? {
        (try? String(contentsOfFile: path("child"), encoding: .utf8)).flatMap { pid_t($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
    }
}
