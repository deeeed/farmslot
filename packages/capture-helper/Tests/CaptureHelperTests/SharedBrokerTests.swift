import Darwin
import Foundation
import XCTest
@testable import capture_helper

/// Callers that share the host's one broker, driven through the real binary with simulated frames.
extension CaptureHelperTests {
    private func startRecording(
        window: Int, output: String, environment: [String: String], log: URL
    ) throws -> (process: Process, stdin: Pipe) {
        let stdin = Pipe()
        let process = try startBackgroundHelper(
            arguments: ["record", "--framed", "--window-id", "\(window)", "--output", output],
            environment: environment, stdin: stdin, stderrLog: log
        )
        try waitUntil(timeout: 5) { try String(contentsOf: log).contains("\"record_ready\"") }
        return (process, stdin)
    }

    private func finish(_ recording: (process: Process, stdin: Pipe), commands: String = "stop\n") throws {
        recording.stdin.fileHandleForWriting.write(Data(commands.utf8))
        recording.stdin.fileHandleForWriting.closeFile()
        try waitUntil(timeout: 5) { !recording.process.isRunning }
        XCTAssertEqual(recording.process.terminationStatus, 0)
    }

    private func simulated(_ environment: [String: String]) -> [String: String] {
        environment.merging(["CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES": "10000"]) { $1 }
    }

    func testSecondRecordingOfTheSameWindowIsBusyAndTouchesNothing() throws {
        let dir = try makeTempDirectory()
        let (environment, socketPath) = makeBrokerEnvironment(dir, idleTimeout: 0.4)
        let env = simulated(environment)
        let first = try startRecording(
            window: 1, output: dir.appendingPathComponent("first.mp4").path, environment: env,
            log: dir.appendingPathComponent("first.jsonl"))

        let output = dir.appendingPathComponent("second.mp4")
        try Data("retained evidence".utf8).write(to: output)
        let arguments = ["record", "--window-id", "1", "--duration", "0.3", "--output", output.path]
        let refused = try runCommand(executableURL: helperURL(), arguments: arguments, environment: env)
        XCTAssertEqual(refused.status, 1, refused.stderr)
        XCTAssertEqual(try parseFirstJSONLine(refused.stderr)["code"] as? String, "capture_busy", refused.stderr)
        XCTAssertEqual(try String(contentsOf: output), "retained evidence")
        // Busy also with the first recorder's own output, and without creating a directory.
        for path in ["first.mp4", "missing/second.mp4"] {
            let again = try runCommand(
                executableURL: helperURL(),
                arguments: ["record", "--window-id", "1", "--output", dir.appendingPathComponent(path).path],
                environment: env)
            XCTAssertEqual(try parseFirstJSONLine(again.stderr)["code"] as? String, "capture_busy", again.stderr)
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: dir.path + "/missing"))
        XCTAssertTrue(first.process.isRunning)

        // The window is free again as soon as the first recorder has exited.
        try finish(first)
        let retried = try runCommand(executableURL: helperURL(), arguments: arguments, environment: env)
        XCTAssertEqual(retried.status, 0, retried.stderr)
        try waitForBrokerIdleExit(dir: dir, socketPath: socketPath)
    }

    func testOutputRootsLimitOneSessionOfASharedBroker() throws {
        let dir = try makeTempDirectory()
        let (environment, socketPath) = makeBrokerEnvironment(dir, idleTimeout: 1)
        let task = dir.appendingPathComponent("task")
        try FileManager.default.createDirectory(at: task, withIntermediateDirectories: true)
        let outside = dir.appendingPathComponent("outside").path
        var limited = simulated(environment)
        limited[OutputRoots.environmentKey] = String(decoding: try JSONEncoder().encode([task.path]), as: UTF8.self)

        // The limited caller starts the broker, which must not keep the limit for the next caller.
        let log = dir.appendingPathComponent("limited.jsonl")
        let recording = try startRecording(
            window: 1, output: task.appendingPathComponent("run.mp4").path, environment: limited, log: log)
        for command in ["record", "snapshot"] {
            let refused = try runCommand(
                executableURL: helperURL(), arguments: [command, "--window-id", "2", "--output", outside + "/x"],
                environment: limited)
            XCTAssertEqual(refused.status, 1, refused.stderr)
            XCTAssertEqual(try parseFirstJSONLine(refused.stderr)["code"] as? String, "output_not_allowed", refused.stderr)
        }
        let unlimited = try runCommand(
            executableURL: helperURL(),
            arguments: ["record", "--window-id", "2", "--duration", "0.3", "--output", dir.path + "/other/run.mp4"],
            environment: simulated(environment))
        XCTAssertEqual(unlimited.status, 0, unlimited.stderr)

        try finish(recording, commands: "snapshot \(outside)/frame.png\nsnapshot \(task.path)/frame.png\nstop\n")
        let events = try parseJSONEvents(String(contentsOf: log))
        XCTAssertEqual(events.compactMap { $0["code"] as? String }, ["output_not_allowed"])
        XCTAssertFalse(FileManager.default.fileExists(atPath: outside))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: task.path).sorted(),
                       ["frame.png", "run.mp4", "run.mp4.timing.json"])
        try waitForBrokerIdleExit(dir: dir, socketPath: socketPath)
    }

    func testCallersWithAnotherSocketJoinTheBrokerThatOwnsTheHost() throws {
        let dir = try makeTempDirectory()
        let (environment, socketPath) = makeBrokerEnvironment(dir, idleTimeout: 0.4)
        let first = try startRecording(
            window: 1, output: dir.appendingPathComponent("first.mp4").path, environment: simulated(environment),
            log: dir.appendingPathComponent("first.jsonl"))
        var other = simulated(environment)
        let otherSocket = socketPath + ".other"
        other["CAPTURE_HELPER_TEST_SOCKET_PATH"] = otherSocket
        let joined = try runCommand(
            executableURL: helperURL(),
            arguments: ["record", "--window-id", "2", "--duration", "0.3", "--output", dir.path + "/joined.mp4"],
            environment: other)
        XCTAssertEqual(joined.status, 0, joined.stderr)
        XCTAssertFalse(FileManager.default.fileExists(atPath: otherSocket))
        try finish(first)
        try waitForBrokerIdleExit(dir: dir, socketPath: socketPath)
    }

    func testARelativeSocketIsPublishedForOtherWorkingDirectories() throws {
        let dir = URL(fileURLWithPath: "/private/tmp/ch-rel-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try FileManager.default.removeItem(at: dir) }
        var (environment, socketPath) = makeBrokerEnvironment(dir, idleTimeout: 0.4)
        environment["CAPTURE_HELPER_TEST_SOCKET_PATH"] = "../broker.sock"
        // Joined to this directory without resolving `..`, the path is too long for a socket.
        let cwd = dir.appendingPathComponent(String(repeating: "d", count: 90))
        try FileManager.default.createDirectory(at: cwd, withIntermediateDirectories: true)
        let log = dir.appendingPathComponent("first.jsonl")
        let stdin = Pipe()
        let first = try startBackgroundHelper(
            arguments: ["record", "--framed", "--window-id", "1", "--output", "first.mp4"],
            environment: simulated(environment), cwd: cwd, stdin: stdin, stderrLog: log)
        try waitUntil(timeout: 5) { try String(contentsOf: log).contains("\"record_ready\"") }

        environment["CAPTURE_HELPER_TEST_SOCKET_PATH"] = socketPath
        let joined = try runCommand(
            executableURL: helperURL(),
            arguments: ["record", "--window-id", "2", "--duration", "0.3", "--output", dir.path + "/joined.mp4"],
            environment: simulated(environment))
        XCTAssertEqual(joined.status, 0, joined.stderr)
        try finish((first, stdin))
        socketPath = dir.appendingPathComponent("broker.sock").path
        try waitForBrokerIdleExit(dir: dir, socketPath: socketPath)
    }

    func testSimulatorLookupUsesTheXcodeOfEachSession() throws {
        let dir = try makeTempDirectory()
        // /usr/bin/xcrun runs the xcrun of the selected developer directory.
        for name in ["one", "two"] {
            let bin = dir.appendingPathComponent("\(name)/usr/bin")
            try FileManager.default.createDirectory(at: bin, withIntermediateDirectories: true)
            let xcrun = bin.appendingPathComponent("xcrun")
            try "#!/bin/sh\necho '{\"devices\":{\"r\":[{\"udid\":\"U\",\"name\":\"\(name)\"}]}}'\n"
                .write(to: xcrun, atomically: true, encoding: .utf8)
            try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: xcrun.path)
        }
        for name in ["one", "two"] {
            let environment = ["DEVELOPER_DIR": dir.appendingPathComponent(name).path]
            XCTAssertEqual(loadSimulatorDeviceInfo(udid: "U", environment: environment)?.name, name)
        }
    }

    func testAutoSpawnedBrokerKeepsNothingOfItsStarter() throws {
        let dir = try makeTempDirectory()
        let (environment, socketPath) = makeBrokerEnvironment(dir, idleTimeout: 0.4)
        var env = simulated(environment)
        env["LITELLM_API_KEY"] = "starter-secret"
        env["TMPDIR"] = dir.path
        env["DEVELOPER_DIR"] = dir.path
        XCTAssertEqual(BrokerConfig.forwardedEnvironment(from: env)["DEVELOPER_DIR"], dir.path, "sent per session")
        env[OutputRoots.environmentKey] = "[\"\(dir.path)\"]"
        let recording = try startRecording(
            window: 1, output: dir.appendingPathComponent("run.mp4").path, environment: env,
            log: dir.appendingPathComponent("run.jsonl"))

        let marker = try String(contentsOf: dir.appendingPathComponent("access.lock"))
        let pid = try XCTUnwrap(marker.split(separator: " ").first { $0.hasPrefix("pid=") }?.dropFirst(4))
        // launchd is the parent, so killing the starter's process tree does not reach the broker.
        let shown = try runCommand(
            executableURL: URL(fileURLWithPath: "/bin/ps"),
            arguments: ["-E", "-ww", "-o", "ppid=,command=", "-p", String(pid)])
        XCTAssertTrue(shown.stdout.trimmingCharacters(in: .whitespaces).hasPrefix("1 "), shown.stdout)
        XCTAssertTrue(shown.stdout.contains("CAPTURE_HELPER_TEST_ACCESS_PATH="), shown.stdout)
        for name in ["LITELLM_API_KEY", " TMPDIR=", " PATH=", "DEVELOPER_DIR", OutputRoots.environmentKey] {
            XCTAssertFalse(shown.stdout.contains(name), name)
        }
        let cwd = try runCommand(
            executableURL: URL(fileURLWithPath: "/usr/sbin/lsof"), arguments: ["-a", "-d", "cwd", "-Fn", "-p", String(pid)])
        XCTAssertTrue(cwd.stdout.contains("\nn/\n"), cwd.stdout)
        try finish(recording)
        try waitForBrokerIdleExit(dir: dir, socketPath: socketPath)
    }
}
