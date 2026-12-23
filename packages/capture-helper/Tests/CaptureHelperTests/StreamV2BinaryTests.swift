import Darwin
import Foundation
import XCTest

/// Drives the real `capture-helper stream --framed --protocol-version 2` binary with the
/// simulated-frame hook (real VideoToolbox encoding, no ScreenCaptureKit permission needed).
final class StreamV2BinaryTests: XCTestCase {
    private struct Frame {
        let flags: UInt8
        let index: UInt8
        let captureGen: UInt16
        let geomGen: UInt16
        let pts: UInt64
        let payload: Data
    }

    private final class Harness: @unchecked Sendable {
        let process = Process()
        let stdin = Pipe()
        let stdout = Pipe()
        let stderr = Pipe()
        private let lock = NSLock()
        private var events: [[String: Any]] = []
        private var rawStdout = Data()
        private var stderrBuffer = Data()

        func start(binary: URL, arguments: [String], environment: [String: String]) throws {
            process.executableURL = binary
            process.arguments = arguments
            process.environment = environment
            process.standardInput = stdin
            process.standardOutput = stdout
            process.standardError = stderr
            stdout.fileHandleForReading.readabilityHandler = { [weak self] handle in
                let data = handle.availableData
                guard let self, !data.isEmpty else { return }
                self.lock.withLock { self.rawStdout.append(data) }
            }
            stderr.fileHandleForReading.readabilityHandler = { [weak self] handle in
                let data = handle.availableData
                guard let self, !data.isEmpty else { return }
                self.lock.withLock {
                    self.stderrBuffer.append(data)
                    while let newline = self.stderrBuffer.firstIndex(of: 0x0A) {
                        let line = self.stderrBuffer[self.stderrBuffer.startIndex..<newline]
                        self.stderrBuffer.removeSubrange(self.stderrBuffer.startIndex...newline)
                        if let object = (try? JSONSerialization.jsonObject(with: Data(line))) as? [String: Any] {
                            self.events.append(object)
                        }
                    }
                }
            }
            try process.run()
        }

        func send(_ line: String) {
            stdin.fileHandleForWriting.write(Data((line + "\n").utf8))
        }

        var allEvents: [[String: Any]] { lock.withLock { events } }

        func waitEvent(after count: Int = 0, timeout: TimeInterval = 5, _ predicate: ([String: Any]) -> Bool) throws -> [String: Any] {
            let deadline = Date().addingTimeInterval(timeout)
            while Date() < deadline {
                if let event = lock.withLock({ events.dropFirst(count).first(where: predicate) }) {
                    return event
                }
                Thread.sleep(forTimeInterval: 0.01)
            }
            throw NSError(domain: "StreamV2BinaryTests", code: 1, userInfo: [NSLocalizedDescriptionKey: "timed out; events: \(allEvents)"])
        }

        func frames() -> [Frame] {
            let data = lock.withLock { rawStdout }
            var frames: [Frame] = []
            var offset = 0
            let bytes = [UInt8](data)
            func be(_ start: Int, _ count: Int) -> UInt64 {
                (0..<count).reduce(UInt64(0)) { ($0 << 8) | UInt64(bytes[start + $1]) }
            }
            while offset + 18 <= bytes.count {
                let length = Int(be(offset, 4))
                guard offset + 18 + length <= bytes.count else { break }
                frames.append(Frame(
                    flags: bytes[offset + 4],
                    index: bytes[offset + 5],
                    captureGen: UInt16(be(offset + 6, 2)),
                    geomGen: UInt16(be(offset + 8, 2)),
                    pts: be(offset + 10, 8),
                    payload: Data(bytes[(offset + 18)..<(offset + 18 + length)])
                ))
                offset += 18 + length
            }
            return frames
        }

        func stop() {
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
            process.waitUntilExit()
            stdout.fileHandleForReading.readabilityHandler = nil
            stderr.fileHandleForReading.readabilityHandler = nil
        }
    }

    private func helperURL() -> URL {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        if let override = ProcessInfo.processInfo.environment["CAPTURE_HELPER_TEST_BINARY"], FileManager.default.isExecutableFile(atPath: override) {
            return URL(fileURLWithPath: override)
        }
        return root.appendingPathComponent(".build/debug/capture-helper")
    }

    private func environment(direct: Bool) throws -> [String: String] {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ch-v2-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var env = ProcessInfo.processInfo.environment
        env["CAPTURE_HELPER_TEST_ACCESS_PATH"] = dir.appendingPathComponent("access.lock").path
        env["CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES"] = "100000"
        if direct {
            env["CAPTURE_HELPER_NO_BROKER"] = "1"
        } else {
            let socket = "/tmp/ch-v2-\(getuid())-\(UUID().uuidString.prefix(8)).sock"
            env["CAPTURE_HELPER_TEST_SOCKET_PATH"] = socket
            env["CAPTURE_HELPER_IDLE_TIMEOUT"] = "0.3"
            env["CAPTURE_HELPER_ALLOW_HEADLESS_BROKER"] = "1"
            env.removeValue(forKey: "CAPTURE_HELPER_NO_BROKER")
            addTeardownBlock { try? FileManager.default.removeItem(atPath: socket) }
        }
        return env
    }

    private func add(_ generation: Int, fps: Int = 30, cropMode: String = "none") -> String {
        "{\"cmd\":\"add\",\"targetId\":\"sim:\(generation)\",\"generation\":\(generation),\"fps\":\(fps),\"size\":720,\"bitrate\":800000,\"cropMode\":\"\(cropMode)\",\"select\":{\"windowId\":1}}"
    }

    func testUntrustedReasonIsReportedWhileUntrustedOnly() throws {
        let harness = Harness()
        try harness.start(binary: helperURL(), arguments: ["stream", "--framed", "--protocol-version", "2"], environment: environment(direct: true))
        defer { harness.stop() }
        harness.send(add(1, cropMode: "content"))
        let added = try harness.waitEvent { $0["type"] as? String == "added" }
        XCTAssertEqual(added["geometryTrusted"] as? Bool, false)
        XCTAssertEqual(added["untrustedReason"] as? String, "simulated_window")
        let index = try XCTUnwrap(added["index"] as? Int)
        harness.send("{\"cmd\":\"reconfigure\",\"index\":\(index),\"generation\":1,\"fps\":15,\"size\":320,\"bitrate\":400000}")
        let reconfigured = try harness.waitEvent { $0["type"] as? String == "reconfigured" }
        XCTAssertEqual(reconfigured["untrustedReason"] as? String, "simulated_window")
        harness.send(add(2))
        let trusted = try harness.waitEvent { $0["type"] as? String == "added" && $0["generation"] as? Int == 2 }
        XCTAssertEqual(trusted["geometryTrusted"] as? Bool, true)
        XCTAssertNil(trusted["untrustedReason"])
    }

    func testV2LifecycleHelloAddFramesIdrStaleRemoveAndIndexReuse() throws {
        for direct in [true, false] {
            let mode = direct ? "direct" : "broker"
            let harness = Harness()
            try harness.start(binary: helperURL(), arguments: ["stream", "--framed", "--protocol-version", "2"], environment: environment(direct: direct))
            defer { harness.stop() }

            let hello = try harness.waitEvent { _ in true }
            XCTAssertEqual(hello["type"] as? String, "hello", mode)
            XCTAssertEqual(hello["protocolVersion"] as? Int, 2, mode)
            XCTAssertEqual(hello["capabilities"] as? [String], ["per-window-config", "idr", "nv12", "crop-roi", "static-reencode", "framed-v2"], mode)

            harness.send(add(5))
            let added = try harness.waitEvent { $0["type"] as? String == "added" || $0["type"] as? String == "add_failed" }
            XCTAssertEqual(added["type"] as? String, "added", "\(mode): \(added)")
            XCTAssertEqual(added["targetId"] as? String, "sim:5")
            XCTAssertEqual(added["generation"] as? Int, 5)
            XCTAssertEqual(added["codec"] as? String, "h264")
            XCTAssertEqual(added["geometryTrusted"] as? Bool, true)
            XCTAssertEqual(added["geomGen"] as? Int, 0)
            XCTAssertNotNil(added["profile"] as? String)
            XCTAssertNotNil(added["lowLatencyRc"] as? Bool)
            XCTAssertNotNil(added["hwAccelerated"] as? Bool)
            XCTAssertEqual(added["fps"] as? Int, 30)
            XCTAssertEqual(added["bitrate"] as? Int, 800_000)
            let index = try XCTUnwrap(added["index"] as? Int)

            try waitUntil { harness.frames().count >= 5 }
            let first = try XCTUnwrap(harness.frames().first)
            XCTAssertEqual(first.flags & 0x01, 1, "\(mode): first frame must be a keyframe")
            XCTAssertEqual(first.flags & 0x04, 0x04, "\(mode): geometryTrusted bit")
            XCTAssertEqual(first.captureGen, 5)
            XCTAssertEqual(Array(first.payload.prefix(4)), [0, 0, 0, 1], "\(mode): Annex B 4-byte start code")
            XCTAssertEqual(first.payload[4] & 0x1F, 7, "\(mode): keyframe starts with an SPS")
            let frames = harness.frames()
            XCTAssertTrue(zip(frames, frames.dropFirst()).allSatisfy { $0.pts < $1.pts }, "\(mode): capturePtsUs monotonic")

            // idr -> next frame on that slot is a keyframe.
            let before = harness.frames().count
            harness.send("{\"cmd\":\"idr\",\"index\":\(index),\"generation\":5}")
            try waitUntil { harness.frames().dropFirst(before).contains { $0.flags & 0x01 == 1 } }

            // Stale and missing-slot commands are rejected and do not stop the slot.
            var mark = harness.allEvents.count
            harness.send("{\"cmd\":\"remove\",\"index\":\(index),\"generation\":4}")
            let stale = try harness.waitEvent(after: mark) { $0["type"] as? String == "command_rejected" }
            XCTAssertEqual(stale["reason"] as? String, "stale_generation")
            XCTAssertEqual(stale["cmd"] as? String, "remove")
            mark = harness.allEvents.count
            harness.send("{\"cmd\":\"idr\",\"index\":200,\"generation\":5}")
            XCTAssertEqual(try harness.waitEvent(after: mark) { $0["type"] as? String == "command_rejected" }["reason"] as? String, "no_slot")
            let stillStreaming = harness.frames().count
            try waitUntil { harness.frames().count > stillStreaming + 3 }

            // reconfigure keeps the generation and reports the new quality; next frame is an IDR.
            mark = harness.allEvents.count
            let framesBeforeReconfigure = harness.frames().count
            harness.send("{\"cmd\":\"reconfigure\",\"index\":\(index),\"generation\":5,\"fps\":15,\"size\":720,\"bitrate\":500000}")
            let reconfigured = try harness.waitEvent(after: mark) { ($0["type"] as? String)?.hasPrefix("reconfigure") == true }
            XCTAssertEqual(reconfigured["type"] as? String, "reconfigured", "\(mode): \(reconfigured)")
            XCTAssertEqual(reconfigured["fps"] as? Int, 15)
            XCTAssertEqual(reconfigured["generation"] as? Int, 5)
            XCTAssertNil(reconfigured["targetId"])
            try waitUntil { harness.frames().count > framesBeforeReconfigure + 2 }

            // Remove, then a new add reuses the index with a new generation; the stale remove must not kill it.
            mark = harness.allEvents.count
            harness.send("{\"cmd\":\"remove\",\"index\":\(index),\"generation\":5}")
            let removed = try harness.waitEvent(after: mark) { $0["type"] as? String == "removed" }
            XCTAssertEqual(removed["generation"] as? Int, 5)
            mark = harness.allEvents.count
            harness.send(add(6))
            let successor = try harness.waitEvent(after: mark) { $0["type"] as? String == "added" }
            XCTAssertEqual(successor["index"] as? Int, index)
            mark = harness.allEvents.count
            harness.send("{\"cmd\":\"remove\",\"index\":\(index),\"generation\":5}")
            XCTAssertEqual(try harness.waitEvent(after: mark) { $0["type"] as? String == "command_rejected" }["reason"] as? String, "stale_generation")
            try waitUntil { harness.frames().contains { $0.captureGen == 6 } }

            // Invalid lines are reported without killing the session.
            mark = harness.allEvents.count
            harness.send("{\"cmd\":\"add\",\"targetId\":\"bad\",\"generation\":1,\"fps\":120,\"size\":720,\"bitrate\":800000,\"cropMode\":\"none\",\"select\":{\"pid\":1}}")
            let addFailed = try harness.waitEvent(after: mark) { $0["type"] as? String == "add_failed" }
            XCTAssertEqual(addFailed["targetId"] as? String, "bad")
            XCTAssertEqual(addFailed["generation"] as? Int, 1)

            harness.send("{\"cmd\":\"quit\"}")
            try waitUntil(timeout: 5) { !harness.process.isRunning }
            XCTAssertEqual(harness.process.terminationStatus, 0, mode)
        }
    }

    func testV2ExitsOnStdinEOFAndRejectsUnknownVersionsAndTargetFlags() throws {
        let harness = Harness()
        try harness.start(binary: helperURL(), arguments: ["stream", "--framed", "--protocol-version", "2"], environment: environment(direct: true))
        defer { harness.stop() }
        _ = try harness.waitEvent { $0["type"] as? String == "hello" }
        try harness.stdin.fileHandleForWriting.close()
        try waitUntil(timeout: 5) { !harness.process.isRunning }
        XCTAssertEqual(harness.process.terminationStatus, 0)

        for args in [["stream", "--framed", "--protocol-version", "3"], ["stream", "--framed", "--protocol-version", "2", "--pid", "1"], ["record", "--protocol-version", "2"]] {
            let process = Process()
            process.executableURL = helperURL()
            process.arguments = args
            process.environment = try environment(direct: true)
            let err = Pipe()
            process.standardError = err
            process.standardOutput = FileHandle.nullDevice
            try process.run()
            process.waitUntilExit()
            let text = String(decoding: err.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
            XCTAssertEqual(process.terminationStatus, 2, "\(args): \(text)")
            XCTAssertTrue(text.contains("\"type\":\"error\""), text)
        }
    }

    private func waitUntil(timeout: TimeInterval = 5, _ condition: () -> Bool) throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return }
            Thread.sleep(forTimeInterval: 0.01)
        }
        throw NSError(domain: "StreamV2BinaryTests", code: 2, userInfo: [NSLocalizedDescriptionKey: "condition not met within \(timeout)s"])
    }
}
