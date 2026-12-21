import Darwin
import Foundation
import XCTest
@testable import capture_helper

final class ReplaceFileTests: XCTestCase {
    func testReplacesTheFileUnderTheCallersUmaskAndLeavesNoStagingFile() throws {
        let directory = try makeDirectory()
        let target = directory.appendingPathComponent("frame.png")
        try Data("old".utf8).write(to: target)
        let previous = umask(0o077)
        defer { umask(previous) }

        try replaceFile(at: target, with: Data("new".utf8))

        XCTAssertEqual(try Data(contentsOf: target), Data("new".utf8))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path), ["frame.png"])
        let mode = try FileManager.default.attributesOfItem(atPath: target.path)[.posixPermissions] as? Int
        XCTAssertEqual(mode, 0o600)
    }

    func testMissingDirectoryFailsWithoutLeavingAFile() {
        let target = FileManager.default.temporaryDirectory
            .appendingPathComponent("replace-file-missing-\(UUID().uuidString)/frame.png")
        XCTAssertThrowsError(try replaceFile(at: target, with: Data("x".utf8)))
        XCTAssertFalse(FileManager.default.fileExists(atPath: target.path))
    }

    func testStagesAMaximalNameWithinTheComponentLimit() throws {
        let directory = try makeDirectory()
        let target = directory.appendingPathComponent(String(repeating: "f", count: 251) + ".png")

        try replaceFile(at: target, with: Data("png".utf8))

        XCTAssertEqual(try Data(contentsOf: target), Data("png".utf8))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path), [target.lastPathComponent])
    }

    private func makeDirectory() throws -> URL {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("replace-file-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        return directory
    }
}

extension CaptureHelperTests {
    /// A blind Farmslot trial's sandbox: user temp and shared temp are not writable, the host
    /// capture lock is readable only. A recording still takes its session snapshot and timing.
    func testSandboxedRecordingWritesSnapshotAndTimingBesideTheirDestination() throws {
        let root = URL(fileURLWithPath: "/private/tmp/capture-helper-sandbox-\(UUID().uuidString)")
        let output = root.appendingPathComponent("out")
        let locks = root.appendingPathComponent("locks")
        for directory in [output, locks] {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        }
        addTeardownBlock { try? FileManager.default.removeItem(at: root) }
        let lock = locks.appendingPathComponent("capture.lock")
        FileManager.default.createFile(atPath: lock.path, contents: nil)
        let profile = root.appendingPathComponent("sandbox.sb")
        try """
        (version 1)
        (allow default)
        (deny file-write* (subpath "/private/var/folders") (subpath "/private/tmp"))
        (allow file-write* (subpath "\(output.path)"))
        """.write(to: profile, atomically: false, encoding: .utf8)
        let video = output.appendingPathComponent("run.mp4").path
        let snapshot = output.appendingPathComponent("frame.png").path

        let result = try runCommand(
            executableURL: URL(fileURLWithPath: "/usr/bin/sandbox-exec"),
            arguments: ["-f", profile.path, helperURL().path, "record", "--framed", "--window-id", "1",
                        "--output", video],
            environment: [
                "PATH": "/usr/bin:/bin",
                "CAPTURE_HELPER_NO_BROKER": "1",
                "CAPTURE_HELPER_TEST_ACCESS_PATH": lock.path,
                "CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES": String(Int.max),
            ],
            inputCommands: "snapshot \(snapshot)\nstop\n"
        )

        XCTAssertEqual(result.status, 0, result.stderr)
        XCTAssertFalse(result.stderr.contains("Code=513"), result.stderr)
        XCTAssertGreaterThan((try? Data(contentsOf: URL(fileURLWithPath: snapshot)))?.count ?? 0, 0, result.stderr)
        XCTAssertTrue(FileManager.default.fileExists(atPath: video + ".timing.json"), result.stderr)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: output.path).sorted(),
                       ["frame.png", "run.mp4", "run.mp4.timing.json"])
    }
}
