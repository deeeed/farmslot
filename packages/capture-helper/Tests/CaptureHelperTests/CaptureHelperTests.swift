import XCTest
import Darwin

final class CaptureHelperTests: XCTestCase {
    struct CommandResult {
        let status: Int32
        let stdout: String
        let stdoutData: Data
        let stderr: String
    }

    func testVersionProducesMachineReadableJSON() throws {
        let result = try runHelper(["version"])

        XCTAssertEqual(result.status, 0, result.stderr)
        let object = try parseJSONObject(result.stdout)
        XCTAssertEqual(object["name"] as? String, "@farmslot/capture-helper")
        XCTAssertEqual(object["binary"] as? String, "capture-helper")
        XCTAssertEqual(object["version"] as? String, "2.1.0")
        XCTAssertNotNil(object["architecture"])
        XCTAssertNotNil(object["osVersion"])
        XCTAssertTrue((object["capabilities"] as? [String])?.contains("record_session_timing_v1") == true)
        XCTAssertTrue((object["capabilities"] as? [String])?.contains("parallel_sessions_v1") == true)
    }

    func testDoctorResolvesExecutableWhenInvokedFromPath() throws {
        let helper = helperURL()
        let result = try runCommand(
            executableURL: URL(fileURLWithPath: "/usr/bin/env"),
            arguments: ["capture-helper", "doctor", "--json"],
            environment: [
                "PATH": helper.deletingLastPathComponent().path + ":" + (ProcessInfo.processInfo.environment["PATH"] ?? ""),
                "CAPTURE_HELPER_IDLE_TIMEOUT": "0.5",
                "CAPTURE_HELPER_ALLOW_HEADLESS_BROKER": "1"
            ]
        )

        let object = try parseJSONObject(result.stdout)
        let checks = try XCTUnwrap(object["checks"] as? [[String: Any]])
        let nativeBinary = try XCTUnwrap(checks.first { ($0["id"] as? String) == "native_binary" })
        XCTAssertEqual(nativeBinary["ok"] as? Bool, true)
        XCTAssertEqual(nativeBinary["code"] as? String, "native_binary_present")
        let value = try XCTUnwrap(nativeBinary["value"] as? String)
        XCTAssertTrue(value.hasPrefix("/"), value)
        XCTAssertTrue(FileManager.default.isExecutableFile(atPath: value), value)
    }


    func testDoctorDefaultsToHumanOutput() throws {
        let result = try runHelper(["doctor"])

        XCTAssertTrue(
            result.stdout.hasPrefix("capture-helper doctor: OK\n") ||
            result.stdout.hasPrefix("capture-helper doctor: FAILED\n"),
            result.stdout
        )
        XCTAssertTrue(result.stdout.contains("[OK]") || result.stdout.contains("[FAIL]"), result.stdout)
        XCTAssertFalse(result.stdout.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("{"), result.stdout)
    }

    func testDoctorProducesStableCheckCodesAndSummary() throws {
        let result = try runHelper(["doctor", "--json"])

        let object = try parseJSONObject(result.stdout)
        XCTAssertEqual(object["type"] as? String, "doctor")
        XCTAssertNotNil(object["ok"])
        XCTAssertNotNil(object["build"])

        let checks = try XCTUnwrap(object["checks"] as? [[String: Any]])
        let checksById = Dictionary(uniqueKeysWithValues: checks.compactMap { check -> (String, [String: Any])? in
            guard let id = check["id"] as? String else { return nil }
            return (id, check)
        })

        XCTAssertNotNil(checksById["macos"])
        XCTAssertNotNil(checksById["native_binary"])
        XCTAssertNotNil(checksById["ffmpeg"])
        XCTAssertNotNil(checksById["screencapture"])
        XCTAssertNotNil(checksById["window_enumeration"])

        // Whichever way this host is set up, a missing grant is reported and never fails the doctor.
        let accessibility = try XCTUnwrap(checksById["accessibility"])
        XCTAssertEqual(accessibility["required"] as? Bool, false)
        let trusted = accessibility["ok"] as? Bool == true
        XCTAssertEqual(accessibility["code"] as? String, trusted ? "accessibility_trusted" : "accessibility_not_trusted")
        let failures = try XCTUnwrap(object["summary"] as? [String: Any])
        let optional = try XCTUnwrap(failures["optionalFailureCodes"] as? [String])
        XCTAssertEqual(optional.contains("accessibility_not_trusted"), !trusted)

        for check in checks {
            XCTAssertNotNil(check["id"], "check missing id: \(check)")
            XCTAssertNotNil(check["name"], "check missing name: \(check)")
            XCTAssertNotNil(check["ok"], "check missing ok: \(check)")
            XCTAssertNotNil(check["code"], "check missing code: \(check)")
            XCTAssertNotNil(check["required"], "check missing required: \(check)")
            XCTAssertNotNil(check["message"], "check missing message: \(check)")
        }

        let macOSCode = checksById["macos"]?["code"] as? String
        XCTAssertTrue(["macos_supported", "unsupported_macos"].contains(macOSCode))

        let ffmpegCode = checksById["ffmpeg"]?["code"] as? String
        XCTAssertTrue(["ffmpeg_present", "ffmpeg_missing"].contains(ffmpegCode))

        let windowCode = checksById["window_enumeration"]?["code"] as? String
        XCTAssertTrue([
            "window_enumeration_ok",
            "no_capturable_windows",
            "screen_recording_denied",
            "window_server_unavailable",
            "window_enumeration_failed"
        ].contains(windowCode))

        let summary = try XCTUnwrap(object["summary"] as? [String: Any])
        XCTAssertNotNil(summary["requiredFailureCount"])
        XCTAssertNotNil(summary["optionalFailureCount"])
        XCTAssertNotNil(summary["requiredFailureCodes"])
        XCTAssertNotNil(summary["optionalFailureCodes"])
    }

    func testHelpMentionsResolveAndSnapshot() throws {
        let result = try runHelper(["--help"])

        XCTAssertEqual(result.status, 0)
        XCTAssertTrue(result.stderr.contains("capture-helper resolve"), result.stderr)
        XCTAssertTrue(result.stderr.contains("capture-helper snapshot"), result.stderr)
        XCTAssertTrue(result.stderr.contains("snapshot <path>"), result.stderr)
        XCTAssertTrue(result.stderr.contains("stop"), result.stderr)
        XCTAssertTrue(result.stderr.contains("capture-helper permissions"), result.stderr)
        XCTAssertTrue(result.stderr.contains("capture-helper daemon"), result.stderr)
        XCTAssertTrue(result.stderr.contains("--human"), result.stderr)
        XCTAssertTrue(result.stderr.contains("capture-helper -l"), result.stderr)
        XCTAssertTrue(result.stderr.contains("-H"), result.stderr)
        XCTAssertTrue(result.stderr.contains("capture-helper help"), result.stderr)
        XCTAssertTrue(result.stderr.contains("--on-screen"), result.stderr)
        XCTAssertTrue(result.stderr.contains("--all"), result.stderr)
        XCTAssertTrue(result.stderr.contains("record: 30; stream/capture: 15"), result.stderr)
        XCTAssertTrue(result.stderr.contains("record: 1440; stream/capture: 720"), result.stderr)
    }

    func testVersionSupportsHumanOutput() throws {
        let result = try runHelper(["version", "--human"])

        XCTAssertEqual(result.status, 0, result.stderr)
        XCTAssertEqual(result.stdout, "capture-helper 2.1.0\n")
    }

    func testVersionSupportsShortHumanOutput() throws {
        let result = try runHelper(["version", "-h"])

        XCTAssertEqual(result.status, 0, result.stderr)
        XCTAssertEqual(result.stdout, "capture-helper 2.1.0\n")
    }

    func testHelpCommandShowsUsage() throws {
        let result = try runHelper(["help"])

        XCTAssertEqual(result.status, 0)
        XCTAssertTrue(result.stderr.contains("capture-helper — macOS window capture"), result.stderr)
    }

    func testPermissionsStatusOnlyProducesJSON() throws {
        let result = try runHelper(["permissions", "--status-only"])

        let object = try parseJSONObject(result.stdout)
        XCTAssertEqual(object["type"] as? String, "permissions")
        XCTAssertEqual(object["permission"] as? String, "screen_recording")
        XCTAssertNotNil(object["grantedBefore"])
        XCTAssertEqual(object["requestAttempted"] as? Bool, false)
        XCTAssertEqual(object["settingsOpenAttempted"] as? Bool, false)
        XCTAssertNotNil(object["grantedAfter"])
        XCTAssertNotNil(object["launcher"])
        XCTAssertNotNil(object["remediation"])
        let trusted = try XCTUnwrap(object["accessibilityTrusted"] as? Bool)
        XCTAssertEqual(object["accessibilityCode"] as? String, trusted ? nil : "accessibility_not_trusted")
        XCTAssertEqual(object["accessibilityRemediation"] == nil, trusted)
        // The exit code stays about Screen Recording alone.
        XCTAssertEqual(result.status == 0, object["grantedAfter"] as? Bool)
    }

    func testResolveWithoutTargetFailsWithStableErrorCode() throws {
        let result = try runHelper(["resolve"])

        XCTAssertNotEqual(result.status, 0)
        let error = try parseFirstJSONLine(result.stderr)
        XCTAssertEqual(error["type"] as? String, "error")
        XCTAssertEqual(error["code"] as? String, "target_required")
        XCTAssertTrue((error["message"] as? String ?? "").contains("target selector required"))
    }

    func testRecordWithoutOutputFailsBeforeTargetResolution() throws {
        let result = try runHelper(["record", "--window-id", "1"])

        XCTAssertNotEqual(result.status, 0)
        let error = try parseFirstJSONLine(result.stderr)
        XCTAssertEqual(error["type"] as? String, "error")
        XCTAssertEqual(error["code"] as? String, "target_required")
        XCTAssertEqual(error["message"] as? String, "record requires --output PATH")
    }

    func testSnapshotWithoutOutputFailsBeforeTargetResolution() throws {
        let result = try runHelper(["snapshot", "--window-id", "1"])

        XCTAssertNotEqual(result.status, 0)
        let error = try parseFirstJSONLine(result.stderr)
        XCTAssertEqual(error["type"] as? String, "error")
        XCTAssertEqual(error["code"] as? String, "target_required")
        XCTAssertEqual(error["message"] as? String, "snapshot requires --output PATH")
    }

    func testRecordKeepsPartialVideoWhenStreamIsInterrupted() throws {
        let dir = try makeTempDirectory()
        let output = dir.appendingPathComponent("interrupted.mp4").path
        let result = try runHelper(["record", "--window-id", "1", "--output", output],
                                   simulatedInterruptAfterFrames: 10)

        XCTAssertEqual(result.status, 3, result.stderr)
        XCTAssertFalse(result.stderr.contains("record_complete"), result.stderr)
        let event = try parseLastJSONLine(result.stderr)
        XCTAssertEqual(event["type"] as? String, "error")
        XCTAssertEqual(event["code"] as? String, "stream_interrupted")
        XCTAssertEqual(event["frames"] as? Int, 10)
        XCTAssertGreaterThan(event["media_time_ms"] as? Double ?? 0, 0)
        XCTAssertEqual(event["cause"] as? String,
                       "com.apple.ScreenCaptureKit.SCStreamErrorDomain -3805: Failed during stream due to application connection being interrupted")
        XCTAssertEqual(event["output"] as? String, output)
        XCTAssertGreaterThan(event["bytes"] as? Int ?? 0, 0)

        // The timing sidecar is read back from the finalized MP4, so its frame list proves the file is playable.
        let timingPath = try XCTUnwrap(event["timing_path"] as? String)
        XCTAssertEqual(timingPath, output + ".timing.json")
        let timing = try parseJSONObject(String(contentsOfFile: timingPath, encoding: .utf8))
        XCTAssertEqual((timing["frames_ms"] as? [Double])?.count, 10)
        XCTAssertEqual(timing["recording_id"] as? String, event["recording_id"] as? String)
    }

    func testRecordInterruptedBeforeAnyFrameFailsWithoutPartialVideo() throws {
        let dir = try makeTempDirectory()
        let output = dir.appendingPathComponent("empty.mp4").path
        let result = try runHelper(["record", "--window-id", "1", "--output", output],
                                   simulatedInterruptAfterFrames: 0)

        XCTAssertEqual(result.status, 1, result.stderr)
        XCTAssertFalse(result.stderr.contains("stream_interrupted"), result.stderr)
        XCTAssertFalse(FileManager.default.fileExists(atPath: output))
        XCTAssertFalse(FileManager.default.fileExists(atPath: output + ".timing.json"))
    }

    func testRecordRejectsSessionSnapshotAfterStop() throws {
        let dir = try makeTempDirectory()
        let output = dir.appendingPathComponent("recording.mp4").path
        let active = dir.appendingPathComponent("active.png").path
        let stopped = dir.appendingPathComponent("stopped.png").path
        let result = try runHelper(
            ["record", "--framed", "--window-id", "1", "--output", output],
            // Only the explicit stop should end this stream, even if PNG encoding is slow.
            simulatedInterruptAfterFrames: Int.max,
            inputCommands: "snapshot \(active)\nstop\nsnapshot \(stopped)\n"
        )

        XCTAssertEqual(result.status, 0, result.stderr)
        XCTAssertTrue(FileManager.default.fileExists(atPath: active), result.stderr)
        XCTAssertFalse(FileManager.default.fileExists(atPath: stopped), result.stderr)
        let events = try parseJSONEvents(result.stderr)
        let failure = try XCTUnwrap(events.first { ($0["output"] as? String) == stopped })
        XCTAssertEqual(failure["code"] as? String, "snapshot_failed")
        XCTAssertEqual(failure["message"] as? String, "recording session is no longer active")
        let timing = try parseJSONObject(String(contentsOfFile: output + ".timing.json", encoding: .utf8))
        XCTAssertEqual((timing["snapshots"] as? [[String: Any]])?.count, 1)
    }

    func testRecordRejectsSessionSnapshotAfterStreamInterruption() throws {
        let dir = try makeTempDirectory()
        let output = dir.appendingPathComponent("interrupted.mp4").path
        let stopped = dir.appendingPathComponent("stopped.png").path
        let result = try runHelper(
            ["record", "--framed", "--window-id", "1", "--output", output],
            simulatedInterruptAfterFrames: 10,
            inputCommands: "snapshot \(stopped)\n",
            inputEvent: "stream_stopped"
        )

        XCTAssertEqual(result.status, 3, result.stderr)
        XCTAssertFalse(FileManager.default.fileExists(atPath: stopped), result.stderr)
        let events = try parseJSONEvents(result.stderr)
        let failure = try XCTUnwrap(events.first { ($0["output"] as? String) == stopped })
        XCTAssertEqual(failure["code"] as? String, "snapshot_failed")
        XCTAssertEqual(failure["message"] as? String, "recording session is no longer active")
    }

    func testCaptureReportsStreamInterruptionAndExits() throws {
        let result = try runHelper(["capture", "--window-id", "1"], simulatedInterruptAfterFrames: 10)

        XCTAssertEqual(result.status, 3, result.stderr)
        // CI runners can add non-JSON system log lines to stderr; only our JSON events matter here.
        let lines = result.stderr.split(separator: "\n")
            .compactMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
        let event = try XCTUnwrap(lines.first { $0["code"] as? String == "stream_interrupted" }, result.stderr)
        XCTAssertEqual(event["index"] as? Int, 0)
        let frames = event["frames"] as? Int ?? 0
        XCTAssertTrue((1...10).contains(frames), "frames=\(frames)")
        XCTAssertNotNil(event["media_time_ms"] as? Double)
        XCTAssertTrue((event["cause"] as? String ?? "").contains("SCStreamErrorDomain -3805"))
        XCTAssertEqual(lines.last?["type"] as? String, "removed")
        // Frames handed to the encoder were flushed to stdout as Annex-B H.264.
        XCTAssertEqual(Array(result.stdoutData.prefix(4)), [0, 0, 0, 1])
    }

    func testCaptureAccessRefusesEveryCompetingSCKCommandBeforeTouchingOutput() throws {
        let dir = try makeTempDirectory()
        let environment = accessEnvironment(dir)
        let fd = open(dir.appendingPathComponent("access.lock").path, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)
        XCTAssertGreaterThanOrEqual(fd, 0)
        defer { close(fd) }
        XCTAssertEqual(flock(fd, LOCK_EX | LOCK_NB), 0)
        let output = dir.appendingPathComponent("retained.mp4")
        try Data("retained evidence".utf8).write(to: output)
        for command in ["list", "resolve", "snapshot", "record", "capture", "stream"] {
            let result = try runCommand(executableURL: helperURL(),
                arguments: [command, "--window-id", "1", "--output", output.path], environment: environment)
            XCTAssertEqual(result.status, 1, result.stderr)
            XCTAssertEqual(try parseFirstJSONLine(result.stderr)["code"] as? String, "capture_busy", command)
            XCTAssertEqual(try String(contentsOf: output), "retained evidence")
        }
        let doctor = try runCommand(executableURL: helperURL(), arguments: ["doctor", "--json"], environment: environment)
        let report = try parseJSONObject(doctor.stdout)
        XCTAssertEqual(doctor.status, 1, doctor.stderr)
        XCTAssertEqual(report["ok"] as? Bool, false)
        let checks = try XCTUnwrap(report["checks"] as? [[String: Any]])
        let enumeration = try XCTUnwrap(checks.first { $0["id"] as? String == "window_enumeration" })
        XCTAssertEqual(enumeration["code"] as? String, "capture_busy")
        XCTAssertEqual(enumeration["required"] as? Bool, true)
        let summary = try XCTUnwrap(report["summary"] as? [String: Any])
        XCTAssertTrue((summary["requiredFailureCodes"] as? [String])?.contains("capture_busy") == true)
        let version = try runCommand(executableURL: helperURL(), arguments: ["version"], environment: environment)
        XCTAssertEqual(version.status, 0, version.stderr)
        let permissions = try runCommand(executableURL: helperURL(), arguments: ["permissions", "--status-only"], environment: environment)
        XCTAssertEqual(try parseJSONObject(permissions.stdout)["type"] as? String, "permissions")
    }

    func testRecordingWindowPlacementPreservesViewportAndUsesVisibleDisplayCoordinates() throws {
        let dir = try makeTempDirectory()
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        // Compile the actual pure placement function, without importing the CLI's main entry point.
        let source = try String(contentsOf: root.appendingPathComponent("Sources/capture-helper/RecordingWindowGeometry.swift"))
        let script = dir.appendingPathComponent("geometry.swift")
        try (source + """

        let display = CGRect(x: 0, y: 0, width: 1920, height: 1080)
        let offscreen = CGRect(x: 12000, y: 5000, width: 900, height: 700)
        let placed = recordingWindowFrame(offscreen, displays: [display])!
        precondition(display.contains(placed) && placed.size == offscreen.size)
        precondition(placed.origin == CGPoint(x: 1020, y: 380))
        let secondary = CGRect(x: -1920, y: -600, width: 1920, height: 1080)
        let visible = CGRect(x: -1700, y: -400, width: 900, height: 700)
        precondition(recordingWindowFrame(visible, displays: [secondary, display]) == visible)
        let oversized = CGRect(x: -9000, y: -9000, width: 1600, height: 2400)
        let small = CGRect(x: 0, y: 0, width: 800, height: 600)
        let anchored = recordingWindowFrame(oversized, displays: [small])!
        precondition(anchored.origin == small.origin && anchored.size == oversized.size)
        precondition(small.intersects(anchored))
        precondition(recordingWindowFrame(oversized, displays: []) == nil)
        print("geometry verified")
        """).write(to: script, atomically: true, encoding: .utf8)
        let result = try runCommand(executableURL: URL(fileURLWithPath: "/usr/bin/swift"), arguments: [script.path])
        XCTAssertEqual(result.status, 0, result.stderr)
        XCTAssertTrue(result.stdout.contains("geometry verified"), result.stdout)
    }

    func testRecordingWithoutAFirstFrameFailsFastInsteadOfWaitingForItsDuration() throws {
        let dir = try makeTempDirectory()
        var environment = directAccessEnvironment(dir)
        environment["CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES"] = "0"
        environment["CAPTURE_HELPER_TEST_STALL_BEFORE_FIRST_FRAME"] = "1"
        let started = Date()
        let result = try runCommand(executableURL: helperURL(), arguments: [
            "record", "--window-id", "1", "--duration", "30",
            "--output", dir.appendingPathComponent("empty.mp4").path
        ], environment: environment)
        XCTAssertEqual(result.status, 1, result.stderr)
        XCTAssertTrue(result.stderr.contains("No first video frame arrived within 3 seconds"), result.stderr)
        XCTAssertTrue(result.stderr.contains("off-screen"), result.stderr)
        XCTAssertFalse(result.stderr.contains("\"record_ready\""), result.stderr)
        XCTAssertFalse(result.stderr.contains("\"record_complete\""), result.stderr)
        XCTAssertLessThan(Date().timeIntervalSince(started), 10.0)
        try assertAccessReleased(dir)
    }

    func testRecordingKeepsAccessThroughSessionSnapshotsAndNormalCompletion() throws {
        let dir = try makeTempDirectory()
        let output = dir.appendingPathComponent("record.mp4")
        let snapshot = dir.appendingPathComponent("snapshot.png")
        let log = dir.appendingPathComponent("record.jsonl")
        let stdin = Pipe()
        let process = try startDirectAccessOwner(dir, arguments: ["record", "--framed", "--window-id", "1", "--output", output.path],
                                                 stdin: stdin, log: log)
        try waitUntil { (try? String(contentsOf: log).contains("\"record_ready\"")) == true }
        let doctor = try runCommand(executableURL: helperURL(), arguments: ["doctor", "--json"], environment: directAccessEnvironment(dir))
        XCTAssertEqual(doctor.status, 1, doctor.stdout)
        XCTAssertTrue(doctor.stdout.contains("capture_busy"), doctor.stdout)
        stdin.fileHandleForWriting.write(Data("snapshot \(snapshot.path)\nstop\n".utf8))
        stdin.fileHandleForWriting.closeFile()
        try waitUntil { !process.isRunning }
        let logText = try String(contentsOf: log)
        XCTAssertEqual(process.terminationStatus, 0, logText)
        let events = try parseJSONEvents(logText)
        XCTAssertTrue(events.contains { $0["type"] as? String == "snapshot" })
        XCTAssertEqual(events.last?["type"] as? String, "record_complete")
        XCTAssertTrue(FileManager.default.fileExists(atPath: snapshot.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: output.path + ".timing.json"))
        try assertAccessReleased(dir)
    }

    func testFramedStreamCrashReleasesCaptureAccess() throws {
        let dir = try makeTempDirectory()
        let log = dir.appendingPathComponent("stream.jsonl")
        let stdin = Pipe()
        let process = try startDirectAccessOwner(dir, arguments: ["stream", "--window-id", "1"], stdin: stdin, log: log)
        try waitUntil { (try? String(contentsOf: log).contains("\"added\"")) == true }
        let contender = try runCommand(executableURL: helperURL(), arguments: ["list"], environment: directAccessEnvironment(dir))
        XCTAssertEqual(try parseFirstJSONLine(contender.stderr)["code"] as? String, "capture_busy")
        XCTAssertEqual(kill(process.processIdentifier, SIGKILL), 0)
        try waitUntil { !process.isRunning }
        try assertAccessReleased(dir)
    }

    // MARK: - Single-Owner Broker Parallel Session Tests

    func testConcurrentRecordSessionsRunInParallelAndCancelIndependently() throws {
        let dir = try makeTempDirectory()
        let (env, socketPath) = makeBrokerEnvironment(dir, idleTimeout: 0.4)
        let out1 = dir.appendingPathComponent("rec1.mp4").path
        let out2 = dir.appendingPathComponent("rec2.mp4").path
        let snap2 = dir.appendingPathComponent("snap2.png").path
        let log1 = dir.appendingPathComponent("rec1.jsonl")
        let log2 = dir.appendingPathComponent("rec2.jsonl")
        let stdin1 = Pipe()
        let stdin2 = Pipe()

        var simEnv = env
        simEnv["CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES"] = "10000"

        let rec1 = try startBackgroundHelper(
            arguments: ["record", "--framed", "--window-id", "1", "--output", out1],
            environment: simEnv,
            stdin: stdin1,
            stderrLog: log1
        )
        let rec2 = try startBackgroundHelper(
            arguments: ["record", "--framed", "--window-id", "2", "--output", out2],
            environment: simEnv,
            stdin: stdin2,
            stderrLog: log2
        )

        try waitUntil(timeout: 5) {
            (try? String(contentsOf: log1).contains("\"record_ready\"")) == true
                && (try? String(contentsOf: log2).contains("\"record_ready\"")) == true
        }

        // Stop session 1 via SIGINT; session 2 must remain running and unaffected.
        XCTAssertEqual(kill(rec1.processIdentifier, SIGINT), 0)
        try waitUntil(timeout: 5) { !rec1.isRunning }
        let log1Text = try String(contentsOf: log1)
        XCTAssertEqual(rec1.terminationStatus, 0, log1Text)
        XCTAssertTrue(rec2.isRunning, "stopping session 1 must not stop session 2")

        let events1 = try parseJSONEvents(log1Text)
        XCTAssertFalse(events1.contains { ($0["code"] as? String) == "capture_busy" })
        let complete1 = try XCTUnwrap(events1.last { ($0["type"] as? String) == "record_complete" })
        XCTAssertEqual(complete1["output"] as? String, out1)
        XCTAssertTrue(FileManager.default.fileExists(atPath: out1))
        XCTAssertTrue(FileManager.default.fileExists(atPath: out1 + ".timing.json"))

        // Session 2 continues taking a snapshot and finishes cleanly on `stop`.
        stdin2.fileHandleForWriting.write(Data("snapshot \(snap2)\nstop\n".utf8))
        stdin2.fileHandleForWriting.closeFile()
        try waitUntil(timeout: 5) { !rec2.isRunning }
        let log2Text = try String(contentsOf: log2)
        XCTAssertEqual(rec2.terminationStatus, 0, log2Text)

        let events2 = try parseJSONEvents(log2Text)
        XCTAssertFalse(events2.contains { ($0["code"] as? String) == "capture_busy" })
        XCTAssertTrue(events2.contains { ($0["type"] as? String) == "snapshot" })
        let complete2 = try XCTUnwrap(events2.last { ($0["type"] as? String) == "record_complete" })
        XCTAssertEqual(complete2["output"] as? String, out2)
        XCTAssertNotEqual(complete1["recording_id"] as? String, complete2["recording_id"] as? String)
        XCTAssertTrue(FileManager.default.fileExists(atPath: snap2))
        XCTAssertTrue(FileManager.default.fileExists(atPath: out2))
        XCTAssertTrue(FileManager.default.fileExists(atPath: out2 + ".timing.json"))

        try waitForBrokerIdleExit(dir: dir, socketPath: socketPath)
    }

    func testConcurrentStreamRecordDoctorAndListRunWithoutCaptureBusy() throws {
        let dir = try makeTempDirectory()
        let (env, socketPath) = makeBrokerEnvironment(dir, idleTimeout: 0.4)
        let daemon = try startDaemon(socketPath: socketPath, environment: env, idleTimeout: 0)
        try waitUntil(timeout: 3) { FileManager.default.fileExists(atPath: socketPath) }

        var simEnv = env
        simEnv["CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES"] = "10000"

        let streamLog = dir.appendingPathComponent("stream.jsonl")
        let streamOut = dir.appendingPathComponent("stream.bin")
        let streamIn = Pipe()
        let streamProc = try startBackgroundHelper(
            arguments: ["stream", "--framed", "--window-id", "1"],
            environment: simEnv,
            stdin: streamIn,
            stdoutLog: streamOut,
            stderrLog: streamLog
        )

        let recordOutput = dir.appendingPathComponent("parallel.mp4").path
        let recordLog = dir.appendingPathComponent("record.jsonl")
        let recordIn = Pipe()
        let recordProc = try startBackgroundHelper(
            arguments: ["record", "--framed", "--window-id", "1", "--output", recordOutput],
            environment: simEnv,
            stdin: recordIn,
            stderrLog: recordLog
        )

        try waitUntil(timeout: 5) {
            (try? String(contentsOf: streamLog).contains("\"added\"")) == true
                && (try? String(contentsOf: recordLog).contains("\"record_ready\"")) == true
        }

        // Run doctor and list concurrently while both stream and record are active.
        let doctor = try runCommand(executableURL: helperURL(), arguments: ["doctor", "--json"], environment: env)
        let doctorReport = try parseJSONObject(doctor.stdout)
        let checks = try XCTUnwrap(doctorReport["checks"] as? [[String: Any]])
        let enumCheck = try XCTUnwrap(checks.first { ($0["id"] as? String) == "window_enumeration" })
        XCTAssertNotEqual(enumCheck["code"] as? String, "capture_busy", doctor.stdout)

        let list = try runCommand(executableURL: helperURL(), arguments: ["list", "--json"], environment: env)
        XCTAssertFalse(list.stderr.contains("capture_busy"), list.stderr)

        // Cleanly stop record and stream.
        recordIn.fileHandleForWriting.write(Data("stop\n".utf8))
        recordIn.fileHandleForWriting.closeFile()
        try waitUntil(timeout: 5) { !recordProc.isRunning }
        let recordLogText = try String(contentsOf: recordLog)
        XCTAssertEqual(recordProc.terminationStatus, 0, recordLogText)
        XCTAssertTrue(FileManager.default.fileExists(atPath: recordOutput + ".timing.json"))

        try waitUntil(timeout: 3) {
            ((try? FileManager.default.attributesOfItem(atPath: streamOut.path)[.size] as? Int) ?? 0) > 10
        }
        streamIn.fileHandleForWriting.write(Data("q\n".utf8))
        streamIn.fileHandleForWriting.closeFile()
        try waitUntil(timeout: 5) { !streamProc.isRunning }
        let streamLogText = try String(contentsOf: streamLog)
        XCTAssertEqual(streamProc.terminationStatus, 0, streamLogText)

        // Verify framed H.264 header (index 0, Annex-B payload starting with 00 00 00 01).
        let streamBytes = try Data(contentsOf: streamOut)
        XCTAssertGreaterThan(streamBytes.count, 10)
        XCTAssertEqual(streamBytes[5], 0)
        XCTAssertEqual(Array(streamBytes[6..<10]), [0, 0, 0, 1])

        XCTAssertEqual(kill(daemon.processIdentifier, SIGTERM), 0)
        try waitUntil(timeout: 5) { !daemon.isRunning }
        XCTAssertEqual(daemon.terminationStatus, 0)
    }

    func testStreamDisconnectCleansUpOnlyItsOwnSessionAndPreservesNamespaces() throws {
        let dir = try makeTempDirectory()
        let (env, socketPath) = makeBrokerEnvironment(dir, idleTimeout: 0.4)
        var simEnv = env
        simEnv["CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES"] = "10000"

        let log1 = dir.appendingPathComponent("s1.jsonl")
        let out1 = dir.appendingPathComponent("s1.bin")
        let in1 = Pipe()
        let s1 = try startBackgroundHelper(
            arguments: ["stream", "--framed", "--window-id", "1"],
            environment: simEnv,
            stdin: in1,
            stdoutLog: out1,
            stderrLog: log1
        )

        let log2 = dir.appendingPathComponent("s2.jsonl")
        let out2 = dir.appendingPathComponent("s2.bin")
        let in2 = Pipe()
        let s2 = try startBackgroundHelper(
            arguments: ["stream", "--framed", "--window-id", "2"],
            environment: simEnv,
            stdin: in2,
            stdoutLog: out2,
            stderrLog: log2
        )

        try waitUntil(timeout: 5) {
            (try? String(contentsOf: log1).contains("\"added\"")) == true
                && (try? String(contentsOf: log2).contains("\"added\"")) == true
                && ((try? FileManager.default.attributesOfItem(atPath: out1.path)[.size] as? Int) ?? 0) > 10
                && ((try? FileManager.default.attributesOfItem(atPath: out2.path)[.size] as? Int) ?? 0) > 10
        }

        // Both stream sessions own independent windowIndex namespaces starting at 0.
        let added1 = try XCTUnwrap(try parseJSONEvents(try String(contentsOf: log1)).first { ($0["type"] as? String) == "added" })
        let added2 = try XCTUnwrap(try parseJSONEvents(try String(contentsOf: log2)).first { ($0["type"] as? String) == "added" })
        XCTAssertEqual(added1["index"] as? Int, 0)
        XCTAssertEqual(added2["index"] as? Int, 0)

        // Abruptly disconnect client 1 via SIGKILL.
        XCTAssertEqual(kill(s1.processIdentifier, SIGKILL), 0)
        try waitUntil(timeout: 3) { !s1.isRunning }

        // Client 2 must remain alive and continue receiving frames.
        let sizeBefore = (try? FileManager.default.attributesOfItem(atPath: out2.path)[.size] as? Int) ?? 0
        try waitUntil(timeout: 3) {
            let sizeNow = (try? FileManager.default.attributesOfItem(atPath: out2.path)[.size] as? Int) ?? 0
            return s2.isRunning && sizeNow > sizeBefore
        }

        in2.fileHandleForWriting.write(Data("q\n".utf8))
        in2.fileHandleForWriting.closeFile()
        try waitUntil(timeout: 5) { !s2.isRunning }
        let s2LogText = try String(contentsOf: log2)
        XCTAssertEqual(s2.terminationStatus, 0, s2LogText)

        try waitForBrokerIdleExit(dir: dir, socketPath: socketPath)
    }

    func testAutoSpawnedBrokerExitsAfterIdleTimeoutAndReleasesLock() throws {
        let dir = try makeTempDirectory()
        let (env, socketPath) = makeBrokerEnvironment(dir, idleTimeout: 0.4)
        var simEnv = env
        simEnv["CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES"] = "5"

        let output = dir.appendingPathComponent("short.mp4").path
        let result = try runCommand(
            executableURL: helperURL(),
            arguments: ["record", "--window-id", "1", "--output", output],
            environment: simEnv
        )
        XCTAssertEqual(result.status, 3, result.stderr)
        XCTAssertTrue(FileManager.default.fileExists(atPath: output + ".timing.json"))

        // After idle timeout, broker must unlink socket and release the exclusive flock.
        try waitForBrokerIdleExit(dir: dir, socketPath: socketPath)
    }

    func testExplicitDaemonResolvesRelativePathsPerClientCwdAndStopsOnSIGTERM() throws {
        let dir = try makeTempDirectory()
        let (env, socketPath) = makeBrokerEnvironment(dir, idleTimeout: 0)
        let daemon = try startDaemon(socketPath: socketPath, environment: env, idleTimeout: 0)
        try waitUntil(timeout: 3) { FileManager.default.fileExists(atPath: socketPath) }

        let cwd1 = dir.appendingPathComponent("client1")
        let cwd2 = dir.appendingPathComponent("client2")
        try FileManager.default.createDirectory(at: cwd1, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: cwd2, withIntermediateDirectories: true)

        var simEnv = env
        simEnv["CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES"] = "10000"

        let log1 = dir.appendingPathComponent("c1.jsonl")
        let log2 = dir.appendingPathComponent("c2.jsonl")
        let in1 = Pipe()
        let in2 = Pipe()

        let p1 = try startBackgroundHelper(
            arguments: ["record", "--framed", "--window-id", "1", "--output", "sub/out.mp4"],
            environment: simEnv,
            cwd: cwd1,
            stdin: in1,
            stderrLog: log1
        )
        let p2 = try startBackgroundHelper(
            arguments: ["record", "--framed", "--window-id", "2", "--output", "sub/out.mp4"],
            environment: simEnv,
            cwd: cwd2,
            stdin: in2,
            stderrLog: log2
        )

        try waitUntil(timeout: 5) {
            (try? String(contentsOf: log1).contains("\"record_ready\"")) == true
                && (try? String(contentsOf: log2).contains("\"record_ready\"")) == true
        }

        in1.fileHandleForWriting.write(Data("snapshot snaps/shot.png\nstop\n".utf8))
        in1.fileHandleForWriting.closeFile()
        in2.fileHandleForWriting.write(Data("snapshot snaps/shot.png\nstop\n".utf8))
        in2.fileHandleForWriting.closeFile()

        try waitUntil(timeout: 5) { !p1.isRunning && !p2.isRunning }
        let p1LogText = try String(contentsOf: log1)
        let p2LogText = try String(contentsOf: log2)
        XCTAssertEqual(p1.terminationStatus, 0, p1LogText)
        XCTAssertEqual(p2.terminationStatus, 0, p2LogText)

        XCTAssertTrue(FileManager.default.fileExists(atPath: cwd1.appendingPathComponent("sub/out.mp4").path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: cwd1.appendingPathComponent("sub/out.mp4.timing.json").path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: cwd1.appendingPathComponent("snaps/shot.png").path))

        XCTAssertTrue(FileManager.default.fileExists(atPath: cwd2.appendingPathComponent("sub/out.mp4").path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: cwd2.appendingPathComponent("sub/out.mp4.timing.json").path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: cwd2.appendingPathComponent("snaps/shot.png").path))

        XCTAssertEqual(kill(daemon.processIdentifier, SIGTERM), 0)
        try waitUntil(timeout: 5) { !daemon.isRunning }
        XCTAssertEqual(daemon.terminationStatus, 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: socketPath))
        try waitForBrokerIdleExit(dir: dir, socketPath: socketPath)
    }

    func testRacingClientsConvergeOnSingleAutoSpawnedBroker() throws {
        let dir = try makeTempDirectory()
        let (env, socketPath) = makeBrokerEnvironment(dir, idleTimeout: 0.4)
        var simEnv = env
        simEnv["CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES"] = "5"

        var procs: [(Process, URL, String)] = []
        for idx in 1...4 {
            let output = dir.appendingPathComponent("race-\(idx).mp4").path
            let log = dir.appendingPathComponent("race-\(idx).jsonl")
            let proc = try startBackgroundHelper(
                arguments: ["record", "--window-id", "\(idx)", "--output", output],
                environment: simEnv,
                stdin: nil,
                stderrLog: log
            )
            procs.append((proc, log, output))
        }

        try waitUntil(timeout: 10) { procs.allSatisfy { !$0.0.isRunning } }

        for (proc, log, output) in procs {
            let logText = try String(contentsOf: log)
            XCTAssertEqual(proc.terminationStatus, 3, logText)
            XCTAssertFalse(logText.contains("capture_busy"), logText)
            XCTAssertTrue(FileManager.default.fileExists(atPath: output))
            XCTAssertTrue(FileManager.default.fileExists(atPath: output + ".timing.json"))
        }

        try waitForBrokerIdleExit(dir: dir, socketPath: socketPath)
    }

    func testConcurrentRecordRejectsDuplicateOutputPathWithoutClobberingFirst() throws {
        let dir = try makeTempDirectory()
        let (env, socketPath) = makeBrokerEnvironment(dir, idleTimeout: 0.4)
        var simEnv = env
        simEnv["CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES"] = "10000"

        let sharedOutput = dir.appendingPathComponent("shared.mp4").path
        let log1 = dir.appendingPathComponent("dup1.jsonl")
        let in1 = Pipe()

        let rec1 = try startBackgroundHelper(
            arguments: ["record", "--framed", "--window-id", "1", "--output", sharedOutput],
            environment: simEnv,
            stdin: in1,
            stderrLog: log1
        )
        try waitUntil(timeout: 5) { (try? String(contentsOf: log1).contains("\"record_ready\"")) == true }

        // A second concurrent recording targeting the same output path must fail cleanly without clobbering rec1.
        let rec2 = try runCommand(
            executableURL: helperURL(),
            arguments: ["record", "--window-id", "2", "--output", sharedOutput],
            environment: simEnv
        )
        XCTAssertEqual(rec2.status, 1, rec2.stderr)
        let err = try parseFirstJSONLine(rec2.stderr)
        XCTAssertEqual(err["code"] as? String, "record_failed")
        XCTAssertTrue((err["message"] as? String ?? "").contains("already being recorded"), rec2.stderr)
        XCTAssertTrue(rec1.isRunning, "duplicate output rejection must not disrupt the first recording")

        in1.fileHandleForWriting.write(Data("stop\n".utf8))
        in1.fileHandleForWriting.closeFile()
        try waitUntil(timeout: 5) { !rec1.isRunning }
        let log1Text = try String(contentsOf: log1)
        XCTAssertEqual(rec1.terminationStatus, 0, log1Text)
        let events1 = try parseJSONEvents(log1Text)
        XCTAssertEqual(events1.last?["type"] as? String, "record_complete")
        XCTAssertTrue(FileManager.default.fileExists(atPath: sharedOutput))
        XCTAssertTrue(FileManager.default.fileExists(atPath: sharedOutput + ".timing.json"))

        try waitForBrokerIdleExit(dir: dir, socketPath: socketPath)
    }

    func testDoctorReportsStructuredFailureWhenBrokerCannotStart() throws {
        let dir = try makeTempDirectory()
        let (env, socketPath) = makeBrokerEnvironment(dir, idleTimeout: 0.4)
        // Place a regular file at the socket path so broker startup must refuse to unlink it.
        try Data("do-not-delete".utf8).write(to: URL(fileURLWithPath: socketPath))

        let doctor = try runCommand(executableURL: helperURL(), arguments: ["doctor", "--json"], environment: env)
        XCTAssertEqual(doctor.status, 1, doctor.stdout)
        let report = try parseJSONObject(doctor.stdout)
        XCTAssertEqual(report["ok"] as? Bool, false)
        let checks = try XCTUnwrap(report["checks"] as? [[String: Any]])
        let enumeration = try XCTUnwrap(checks.first { ($0["id"] as? String) == "window_enumeration" })
        XCTAssertEqual(enumeration["ok"] as? Bool, false)
        XCTAssertEqual(enumeration["code"] as? String, "setup_failed")
        let summary = try XCTUnwrap(report["summary"] as? [String: Any])
        XCTAssertTrue((summary["requiredFailureCodes"] as? [String])?.contains("setup_failed") == true)
        XCTAssertEqual(try String(contentsOfFile: socketPath, encoding: .utf8), "do-not-delete")
    }

    func testDirectModeStreamExitsCleanlyOnStdoutBrokenPipe() throws {
        let dir = try makeTempDirectory()
        var env = directAccessEnvironment(dir)
        env["CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES"] = "10000"

        let stdinPipe = Pipe() // keep stdin open so only stdout EPIPE stops it
        let stdoutPipe = Pipe()
        let stderrLog = dir.appendingPathComponent("epipe.jsonl")
        FileManager.default.createFile(atPath: stderrLog.path, contents: nil)
        let stderrHandle = try FileHandle(forWritingTo: stderrLog)
        let process = Process()
        process.executableURL = helperURL()
        process.arguments = ["stream", "--framed", "--window-id", "1"]
        process.environment = env
        process.standardInput = stdinPipe
        process.standardOutput = stdoutPipe
        process.standardError = stderrHandle
        try process.run()
        addTeardownBlock {
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
            process.waitUntilExit()
            try? stdinPipe.fileHandleForWriting.close()
            try? stdoutPipe.fileHandleForReading.close()
            try? stderrHandle.close()
        }

        // Bound the wait for initial stdout bytes so a headless VM without a working
        // VideoToolbox H.264 encoder can never hang the test suite.
        guard let chunk = readFirstChunk(from: stdoutPipe.fileHandleForReading, timeout: 5.0), !chunk.isEmpty else {
            let stderrText = (try? String(contentsOf: stderrLog)) ?? ""
            if stderrText.contains("VTCompressionSessionCreate failed") {
                throw XCTSkip("VideoToolbox H.264 encoder unavailable on this host: \(stderrText)")
            }
            XCTFail("direct stream produced no stdout bytes within 5 seconds; stderr: \(stderrText)")
            return
        }
        stdoutPipe.fileHandleForReading.closeFile()

        try waitUntil(timeout: 3) { !process.isRunning }
        XCTAssertEqual(process.terminationStatus, 0)
    }

    func testHeadlessClientRefusesToSpawnBrokerAndReportsWindowServerUnavailable() throws {
        let dir = try makeTempDirectory()
        var (env, socketPath) = makeBrokerEnvironment(dir, idleTimeout: 0.4)
        env.removeValue(forKey: "CAPTURE_HELPER_ALLOW_HEADLESS_BROKER")
        env["CAPTURE_HELPER_TEST_NO_WINDOW_SERVER"] = "1"

        // list must fail fast without spawning a poisoned broker socket.
        let list = try runCommand(executableURL: helperURL(), arguments: ["list", "--json"], environment: env)
        XCTAssertEqual(list.status, 1, list.stderr)
        let listErr = try parseFirstJSONLine(list.stderr)
        XCTAssertEqual(listErr["code"] as? String, "window_server_unavailable")
        XCTAssertFalse(FileManager.default.fileExists(atPath: socketPath))

        // doctor must preserve its structured report with window_server_unavailable and not spawn a broker.
        let doctor = try runCommand(executableURL: helperURL(), arguments: ["doctor", "--json"], environment: env)
        XCTAssertEqual(doctor.status, 1, doctor.stdout)
        let report = try parseJSONObject(doctor.stdout)
        XCTAssertEqual(report["ok"] as? Bool, false)
        let checks = try XCTUnwrap(report["checks"] as? [[String: Any]])
        let enumeration = try XCTUnwrap(checks.first { ($0["id"] as? String) == "window_enumeration" })
        XCTAssertEqual(enumeration["ok"] as? Bool, false)
        XCTAssertEqual(enumeration["code"] as? String, "window_server_unavailable")
        let summary = try XCTUnwrap(report["summary"] as? [String: Any])
        XCTAssertTrue((summary["requiredFailureCodes"] as? [String])?.contains("window_server_unavailable") == true)
        XCTAssertFalse(FileManager.default.fileExists(atPath: socketPath))

        // Explicit daemon must also refuse to start without a WindowServer session.
        let daemon = try runCommand(
            executableURL: helperURL(),
            arguments: ["daemon", "--socket", socketPath, "--idle-timeout", "1"],
            environment: env
        )
        XCTAssertEqual(daemon.status, 1, daemon.stderr)
        let daemonErr = try parseFirstJSONLine(daemon.stderr)
        XCTAssertEqual(daemonErr["code"] as? String, "window_server_unavailable")
        XCTAssertFalse(FileManager.default.fileExists(atPath: socketPath))
    }

    func testHeadlessClientConnectsToAlreadyRunningBroker() throws {
        let dir = try makeTempDirectory()
        let (daemonEnv, socketPath) = makeBrokerEnvironment(dir, idleTimeout: 0)
        let daemon = try startDaemon(socketPath: socketPath, environment: daemonEnv, idleTimeout: 0)
        try waitUntil(timeout: 3) { FileManager.default.fileExists(atPath: socketPath) }

        // Client simulates a headless/SSH session (no WindowServer, no headless-broker opt-in)
        // connecting to an already-running Aqua GUI broker.
        var clientEnv = daemonEnv
        clientEnv.removeValue(forKey: "CAPTURE_HELPER_ALLOW_HEADLESS_BROKER")
        clientEnv["CAPTURE_HELPER_TEST_NO_WINDOW_SERVER"] = "1"
        clientEnv["CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES"] = "5"

        let output = dir.appendingPathComponent("from-ssh.mp4").path
        let result = try runCommand(
            executableURL: helperURL(),
            arguments: ["record", "--window-id", "1", "--output", output],
            environment: clientEnv
        )
        XCTAssertEqual(result.status, 3, result.stderr)
        XCTAssertFalse(result.stderr.contains("window_server_unavailable"), result.stderr)
        XCTAssertTrue(FileManager.default.fileExists(atPath: output))
        XCTAssertTrue(FileManager.default.fileExists(atPath: output + ".timing.json"))

        XCTAssertEqual(kill(daemon.processIdentifier, SIGTERM), 0)
        try waitUntil(timeout: 5) { !daemon.isRunning }
        XCTAssertEqual(daemon.terminationStatus, 0)
    }

    func testBrokerCleansUpAndIdleExitsWhenClientDisconnectsDuringStalledCommand() throws {
        let dir = try makeTempDirectory()
        var (env, socketPath) = makeBrokerEnvironment(dir, idleTimeout: 0.3)
        env["CAPTURE_HELPER_TEST_DISCONNECT_CLEANUP_SECONDS"] = "0.2"
        env["CAPTURE_HELPER_TEST_STALL_COMMAND_SECONDS"] = "30"

        let log = dir.appendingPathComponent("stalled.jsonl")
        let client = try startBackgroundHelper(
            arguments: ["list", "--json"],
            environment: env,
            stdin: nil,
            stderrLog: log
        )

        // Wait for broker socket to appear and let client send request into the stalled command.
        try waitUntil(timeout: 3) { FileManager.default.fileExists(atPath: socketPath) }
        Thread.sleep(forTimeInterval: 0.15)

        // Abruptly disconnect client mid-stall.
        XCTAssertEqual(kill(client.processIdentifier, SIGKILL), 0)
        try waitUntil(timeout: 3) { !client.isRunning }

        // Fallback cleanup (0.2s) + idle timeout (0.3s) must reclaim the connection,
        // unlink the socket, and release access.lock well before the 30s stall ends.
        try waitForBrokerIdleExit(dir: dir, socketPath: socketPath)
    }

    func testRecordFramedAndNonFramedExitCleanlyOnSIGINTAndSIGTERMInBrokerAndDirectModes() throws {
        let cases: [(name: String, framed: Bool, direct: Bool, signal: Int32)] = [
            ("broker-framed-sigint", true, false, SIGINT),
            ("broker-framed-sigterm", true, false, SIGTERM),
            ("broker-nonframed-sigint", false, false, SIGINT),
            ("broker-nonframed-sigterm", false, false, SIGTERM),
            ("direct-framed-sigint", true, true, SIGINT),
            ("direct-framed-sigterm", true, true, SIGTERM),
            ("direct-nonframed-sigint", false, true, SIGINT),
            ("direct-nonframed-sigterm", false, true, SIGTERM)
        ]

        for testCase in cases {
            let dir = try makeTempDirectory()
            let output = dir.appendingPathComponent("\(testCase.name).mp4").path
            let log = dir.appendingPathComponent("\(testCase.name).jsonl")
            let stdin = testCase.framed ? Pipe() : nil
            defer {
                try? stdin?.fileHandleForWriting.close()
                try? stdin?.fileHandleForReading.close()
            }

            let socketPath: String?
            var env: [String: String]
            if testCase.direct {
                env = directAccessEnvironment(dir)
                socketPath = nil
            } else {
                let (brokerEnv, sock) = makeBrokerEnvironment(dir, idleTimeout: 0.3)
                env = brokerEnv
                socketPath = sock
            }
            env["CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES"] = "10000"

            var args = ["record"]
            if testCase.framed { args.append("--framed") }
            args += ["--window-id", "1", "--output", output]

            let proc = try startBackgroundHelper(
                arguments: args,
                environment: env,
                stdin: stdin,
                stderrLog: log
            )
            try waitUntil(timeout: 5) {
                (try? String(contentsOf: log).contains("\"record_ready\"")) == true
            }

            let signalSent = Date()
            XCTAssertEqual(kill(proc.processIdentifier, testCase.signal), 0, testCase.name)
            try waitUntil(timeout: 3) { !proc.isRunning }
            let elapsed = Date().timeIntervalSince(signalSent)
            let logText = try String(contentsOf: log)

            XCTAssertEqual(proc.terminationReason, .exit, "\(testCase.name): \(logText)")
            XCTAssertEqual(proc.terminationStatus, 0, "\(testCase.name): \(logText)")
            XCTAssertLessThan(elapsed, 2.5, "\(testCase.name) took \(elapsed)s to stop")

            let events = try parseJSONEvents(logText)
            let complete = try XCTUnwrap(events.last { ($0["type"] as? String) == "record_complete" }, "\(testCase.name): \(logText)")
            XCTAssertEqual(complete["output"] as? String, output, testCase.name)
            XCTAssertGreaterThan(complete["frames"] as? Int ?? 0, 0, testCase.name)
            XCTAssertTrue(FileManager.default.fileExists(atPath: output), testCase.name)
            XCTAssertTrue(FileManager.default.fileExists(atPath: output + ".timing.json"), testCase.name)

            if let socketPath {
                try waitForBrokerIdleExit(dir: dir, socketPath: socketPath)
            } else {
                try assertAccessReleased(dir)
            }
        }
    }

    func testRecordFramedBeforeFirstFrameExitsPromptlyOnSIGINT() throws {
        for direct in [false, true] {
            let dir = try makeTempDirectory()
            let output = dir.appendingPathComponent("zero-frames.mp4").path
            let log = dir.appendingPathComponent("zero-frames.jsonl")
            let stdin = Pipe()
            defer {
                try? stdin.fileHandleForWriting.close()
                try? stdin.fileHandleForReading.close()
            }

            let socketPath: String?
            var env: [String: String]
            if direct {
                env = directAccessEnvironment(dir)
                socketPath = nil
            } else {
                let (brokerEnv, sock) = makeBrokerEnvironment(dir, idleTimeout: 0.3)
                env = brokerEnv
                socketPath = sock
            }
            env["CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES"] = "0"
            env["CAPTURE_HELPER_TEST_STALL_BEFORE_FIRST_FRAME"] = "1"

            let proc = try startBackgroundHelper(
                arguments: ["record", "--framed", "--window-id", "1", "--output", output],
                environment: env,
                stdin: stdin,
                stderrLog: log
            )
            try waitUntil(timeout: 5) {
                (try? String(contentsOf: log).contains("\"record_waiting\"")) == true
            }

            let signalSent = Date()
            XCTAssertEqual(kill(proc.processIdentifier, SIGINT), 0)
            try waitUntil(timeout: 2.0) { !proc.isRunning }
            let elapsed = Date().timeIntervalSince(signalSent)
            let logText = try String(contentsOf: log)

            XCTAssertEqual(proc.terminationReason, .exit, logText)
            XCTAssertEqual(proc.terminationStatus, 1, logText)
            XCTAssertLessThan(elapsed, 2.0, "expected prompt exit before 3s first-frame timer, took \(elapsed)s")
            XCTAssertTrue(logText.contains("recording finished before any frames were captured"), logText)
            XCTAssertFalse(FileManager.default.fileExists(atPath: output))
            XCTAssertFalse(FileManager.default.fileExists(atPath: output + ".timing.json"))

            if let socketPath {
                try waitForBrokerIdleExit(dir: dir, socketPath: socketPath)
            } else {
                try assertAccessReleased(dir)
            }
        }
    }

    func testStreamFramedExitsCleanlyOnSIGINTAndSIGTERMInBrokerAndDirectModes() throws {
        let cases: [(name: String, direct: Bool, signal: Int32)] = [
            ("broker-stream-sigint", false, SIGINT),
            ("broker-stream-sigterm", false, SIGTERM),
            ("direct-stream-sigint", true, SIGINT),
            ("direct-stream-sigterm", true, SIGTERM)
        ]

        for testCase in cases {
            let dir = try makeTempDirectory()
            let log = dir.appendingPathComponent("\(testCase.name).jsonl")
            let stdoutFile = dir.appendingPathComponent("\(testCase.name).bin")
            let stdin = Pipe()
            defer {
                try? stdin.fileHandleForWriting.close()
                try? stdin.fileHandleForReading.close()
            }

            let socketPath: String?
            var env: [String: String]
            if testCase.direct {
                env = directAccessEnvironment(dir)
                socketPath = nil
            } else {
                let (brokerEnv, sock) = makeBrokerEnvironment(dir, idleTimeout: 0.3)
                env = brokerEnv
                socketPath = sock
            }
            env["CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES"] = "10000"

            let proc = try startBackgroundHelper(
                arguments: ["stream", "--framed", "--window-id", "1"],
                environment: env,
                stdin: stdin,
                stdoutLog: stdoutFile,
                stderrLog: log
            )
            try waitUntil(timeout: 5) {
                (try? String(contentsOf: log).contains("\"added\"")) == true
            }

            let signalSent = Date()
            XCTAssertEqual(kill(proc.processIdentifier, testCase.signal), 0, testCase.name)
            try waitUntil(timeout: 3) { !proc.isRunning }
            let elapsed = Date().timeIntervalSince(signalSent)
            let logText = try String(contentsOf: log)

            XCTAssertEqual(proc.terminationReason, .exit, "\(testCase.name): \(logText)")
            XCTAssertEqual(proc.terminationStatus, 0, "\(testCase.name): \(logText)")
            XCTAssertLessThan(elapsed, 2.5, "\(testCase.name) took \(elapsed)s to stop")

            if let socketPath {
                try waitForBrokerIdleExit(dir: dir, socketPath: socketPath)
            } else {
                try assertAccessReleased(dir)
            }
        }
    }

    private func readFirstChunk(from handle: FileHandle, timeout: TimeInterval) -> Data? {
        let fd = handle.fileDescriptor
        let deadline = Date().addingTimeInterval(timeout)
        var buffer = [UInt8](repeating: 0, count: 4096)

        while true {
            let remaining = deadline.timeIntervalSinceNow
            if remaining <= 0 { return nil }
            var pfd = pollfd(fd: fd, events: Int16(POLLIN | POLLHUP), revents: 0)
            let ms = Int32(max(1, min(remaining * 1000.0, 200.0)))
            let rc = Darwin.poll(&pfd, 1, ms)
            if rc < 0 {
                if errno == EINTR { continue }
                return nil
            }
            if rc == 0 { continue }
            let n = Darwin.read(fd, &buffer, buffer.count)
            if n > 0 {
                return Data(buffer.prefix(n))
            }
            if n == 0 {
                return Data()
            }
            if errno == EINTR || errno == EAGAIN { continue }
            return nil
        }
    }

    private func accessEnvironment(_ dir: URL) -> [String: String] {
        var environment = ProcessInfo.processInfo.environment
        environment["CAPTURE_HELPER_TEST_ACCESS_PATH"] = dir.appendingPathComponent("access.lock").path
        environment["CAPTURE_HELPER_IDLE_TIMEOUT"] = "0.4"
        environment["CAPTURE_HELPER_ALLOW_HEADLESS_BROKER"] = "1"
        return environment
    }

    private func directAccessEnvironment(_ dir: URL) -> [String: String] {
        var environment = accessEnvironment(dir)
        environment["CAPTURE_HELPER_NO_BROKER"] = "1"
        return environment
    }

    func makeBrokerEnvironment(_ dir: URL, idleTimeout: Double) -> ([String: String], String) {
        let shortId = String(UUID().uuidString.prefix(8))
        let socketPath = "/tmp/ch-test-\(getuid())-\(shortId).sock"
        var environment = ProcessInfo.processInfo.environment
        environment["CAPTURE_HELPER_TEST_ACCESS_PATH"] = dir.appendingPathComponent("access.lock").path
        environment["CAPTURE_HELPER_TEST_SOCKET_PATH"] = socketPath
        environment["CAPTURE_HELPER_IDLE_TIMEOUT"] = String(idleTimeout)
        environment["CAPTURE_HELPER_ALLOW_HEADLESS_BROKER"] = "1"
        environment.removeValue(forKey: "CAPTURE_HELPER_NO_BROKER")
        environment.removeValue(forKey: "CAPTURE_HELPER_TEST_NO_WINDOW_SERVER")
        addTeardownBlock {
            try? FileManager.default.removeItem(atPath: socketPath)
        }
        return (environment, socketPath)
    }

    private func startDaemon(socketPath: String, environment: [String: String], idleTimeout: Double) throws -> Process {
        let process = Process()
        process.executableURL = helperURL()
        process.arguments = ["daemon", "--socket", socketPath, "--idle-timeout", String(idleTimeout)]
        process.environment = environment
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        addTeardownBlock {
            if process.isRunning { kill(process.processIdentifier, SIGTERM) }
            let deadline = Date().addingTimeInterval(2)
            while process.isRunning && Date() < deadline {
                Thread.sleep(forTimeInterval: 0.02)
            }
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
            process.waitUntilExit()
        }
        return process
    }

    func startBackgroundHelper(
        arguments: [String],
        environment: [String: String],
        cwd: URL? = nil,
        stdin: Pipe?,
        stdoutLog: URL? = nil,
        stderrLog: URL
    ) throws -> Process {
        FileManager.default.createFile(atPath: stderrLog.path, contents: nil)
        let stderr = try FileHandle(forWritingTo: stderrLog)
        var stdoutHandle: FileHandle? = nil
        if let stdoutLog {
            FileManager.default.createFile(atPath: stdoutLog.path, contents: nil)
            stdoutHandle = try FileHandle(forWritingTo: stdoutLog)
        }
        let process = Process()
        process.executableURL = helperURL()
        process.arguments = arguments
        process.environment = environment
        if let cwd {
            process.currentDirectoryURL = cwd
        }
        process.standardInput = stdin ?? FileHandle.nullDevice
        process.standardOutput = stdoutHandle ?? FileHandle.nullDevice
        process.standardError = stderr
        try process.run()
        addTeardownBlock {
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
            process.waitUntilExit()
            try? stderr.close()
            try? stdoutHandle?.close()
        }
        return process
    }

    func waitForBrokerIdleExit(dir: URL, socketPath: String) throws {
        let lockPath = dir.appendingPathComponent("access.lock").path
        try waitUntil(timeout: 4) {
            if FileManager.default.fileExists(atPath: socketPath) {
                return false
            }
            let fd = open(lockPath, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)
            guard fd >= 0 else { return false }
            defer { close(fd) }
            if flock(fd, LOCK_EX | LOCK_NB) == 0 {
                _ = flock(fd, LOCK_UN)
                return true
            }
            return false
        }
    }

    private func startDirectAccessOwner(_ dir: URL, arguments: [String], stdin: Pipe, log: URL) throws -> Process {
        var environment = directAccessEnvironment(dir)
        environment["CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES"] = "10000"
        return try startBackgroundHelper(arguments: arguments, environment: environment, stdin: stdin, stderrLog: log)
    }

    func waitUntil(timeout: TimeInterval = 2, _ predicate: () throws -> Bool) throws {
        let deadline = Date().addingTimeInterval(timeout)
        while try !predicate() {
            if Date() >= deadline {
                XCTFail("capture process did not reach the expected state within \(timeout) seconds")
                throw NSError(domain: "CaptureHelperTests", code: 1)
            }
            Thread.sleep(forTimeInterval: 0.01)
        }
    }

    private func assertAccessReleased(_ dir: URL) throws {
        // An invalid command never enumerates windows, but must acquire access
        // before reaching argument validation. This is permission-independent.
        let result = try runCommand(executableURL: helperURL(), arguments: ["record", "--window-id", "1"], environment: directAccessEnvironment(dir))
        XCTAssertEqual(try parseFirstJSONLine(result.stderr)["code"] as? String, "target_required")
    }

    private func runHelper(_ arguments: [String], simulatedInterruptAfterFrames: Int? = nil,
                           inputCommands: String? = nil, inputEvent: String = "record_ready") throws -> CommandResult {
        var environment = ProcessInfo.processInfo.environment
        if environment["CAPTURE_HELPER_IDLE_TIMEOUT"] == nil {
            environment["CAPTURE_HELPER_IDLE_TIMEOUT"] = "0.5"
        }
        if environment["CAPTURE_HELPER_ALLOW_HEADLESS_BROKER"] == nil {
            environment["CAPTURE_HELPER_ALLOW_HEADLESS_BROKER"] = "1"
        }
        if let simulatedInterruptAfterFrames {
            // Simulated windows share ids across tests, so each gets its own broker, not the host's.
            environment = try makeBrokerEnvironment(makeTempDirectory(), idleTimeout: 0.4).0
            environment["CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES"] = String(simulatedInterruptAfterFrames)
        }
        return try runCommand(executableURL: helperURL(), arguments: arguments, environment: environment,
                              inputCommands: inputCommands, inputEvent: inputEvent)
    }

    func makeTempDirectory() throws -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("capture-helper-tests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        return dir
    }

    /// Shared with the sandboxed recording test (ReplaceFileTests.swift).
    func runCommand(
        executableURL: URL,
        arguments: [String],
        environment: [String: String]? = nil,
        inputCommands: String? = nil,
        inputEvent: String = "record_ready"
    ) throws -> CommandResult {
        let process = Process()
        process.executableURL = executableURL
        process.arguments = arguments
        process.environment = environment

        let stdout = Pipe()
        let stderr = Pipe()
        process.standardOutput = stdout
        process.standardError = stderr
        let stdin = Pipe()
        if inputCommands != nil { process.standardInput = stdin }

        try process.run()
        // Fail fast instead of hanging the suite if the helper stops exiting on its own.
        let watchdog = DispatchWorkItem { process.terminate() }
        let killWatchdog = DispatchWorkItem {
            if process.isRunning {
                kill(process.processIdentifier, SIGKILL)
            }
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + 20, execute: watchdog)
        DispatchQueue.global().asyncAfter(deadline: .now() + 23, execute: killWatchdog)
        defer {
            watchdog.cancel()
            killWatchdog.cancel()
        }
        // Drain both pipes before waiting so binary stdout larger than the pipe buffer cannot block the child.
        var stderrData = Data()
        let stderrDrained = DispatchSemaphore(value: 0)
        DispatchQueue.global().async {
            var sentCommands = false
            while true {
                let chunk = stderr.fileHandleForReading.availableData
                if chunk.isEmpty { break }
                stderrData.append(chunk)
                if let inputCommands, !sentCommands,
                   String(data: stderrData, encoding: .utf8)?.contains("\"\(inputEvent)\"") == true {
                    sentCommands = true
                    stdin.fileHandleForWriting.write(Data(inputCommands.utf8))
                    stdin.fileHandleForWriting.closeFile()
                }
            }
            stderrDrained.signal()
        }
        let stdoutData = stdout.fileHandleForReading.readDataToEndOfFile()
        stderrDrained.wait()
        process.waitUntilExit()

        return CommandResult(
            status: process.terminationStatus,
            stdout: String(data: stdoutData, encoding: .utf8) ?? "",
            stdoutData: stdoutData,
            stderr: String(data: stderrData, encoding: .utf8) ?? ""
        )
    }

    func helperURL() -> URL {
        if let override = ProcessInfo.processInfo.environment["CAPTURE_HELPER_TEST_BINARY"],
           !override.isEmpty,
           FileManager.default.isExecutableFile(atPath: override) {
            return URL(fileURLWithPath: override)
        }
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()

        let candidates = [
            root.appendingPathComponent(".build/debug/capture-helper"),
            root.appendingPathComponent(".build/release/capture-helper")
        ]
        for candidate in candidates where FileManager.default.isExecutableFile(atPath: candidate.path) {
            return candidate
        }
        XCTFail("capture-helper binary not found in .build/debug or .build/release")
        return candidates[0]
    }

    func testRecordRefusesDirectoryOutputWithoutDeletingIt() throws {
        let parentDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("capture-helper-dir-guard-\(UUID().uuidString)")
        let dir = parentDir.appendingPathComponent("existing-output-dir")
        let sentinel = dir.appendingPathComponent("keep.txt")
        let lockPath = parentDir.appendingPathComponent("access.lock").path
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try Data("keep".utf8).write(to: sentinel)
        defer { try? FileManager.default.removeItem(at: parentDir) }

        var env = ProcessInfo.processInfo.environment
        env["CAPTURE_HELPER_NO_BROKER"] = "1"
        env["CAPTURE_HELPER_TEST_ACCESS_PATH"] = lockPath
        let result = try runCommand(
            executableURL: helperURL(),
            arguments: ["record", "--window-id", "1", "--output", dir.path],
            environment: env
        )
        XCTAssertNotEqual(result.status, 0)
        XCTAssertTrue(FileManager.default.fileExists(atPath: sentinel.path))
        let event = try parseLastJSONLine(result.stderr)
        XCTAssertEqual(event["code"] as? String, "record_failed")
        XCTAssertTrue((event["message"] as? String ?? "").contains("is a directory"))
    }

    func parseJSONEvents(_ text: String) throws -> [[String: Any]] {
        try text.split(separator: "\n")
            .filter { $0.hasPrefix("{") }.map { try parseJSONObject(String($0)) }
    }

    func parseJSONObject(_ text: String) throws -> [String: Any] {
        let data = Data(text.utf8)
        let object = try JSONSerialization.jsonObject(with: data)
        guard let dictionary = object as? [String: Any] else {
            XCTFail("Expected JSON object, got: \(text)")
            return [:]
        }
        return dictionary
    }

    private func parseLastJSONLine(_ text: String) throws -> [String: Any] {
        guard let line = text.split(separator: "\n").last else {
            XCTFail("Expected JSON line, got empty text")
            return [:]
        }
        return try parseJSONObject(String(line))
    }

    func parseFirstJSONLine(_ text: String) throws -> [String: Any] {
        guard let line = text.split(separator: "\n").first else {
            XCTFail("Expected JSON line, got empty text")
            return [:]
        }
        return try parseJSONObject(String(line))
    }
}
