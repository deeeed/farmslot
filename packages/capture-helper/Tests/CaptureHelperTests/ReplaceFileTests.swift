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

        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/sandbox-exec")
        process.arguments = ["-f", profile.path, try helperPath(), "record", "--framed", "--window-id", "1",
                             "--output", video]
        process.environment = [
            "PATH": "/usr/bin:/bin",
            "CAPTURE_HELPER_NO_BROKER": "1",
            "CAPTURE_HELPER_TEST_ACCESS_PATH": lock.path,
            "CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES": String(Int.max),
        ]
        let input = Pipe()
        let errors = Pipe()
        process.standardInput = input
        process.standardOutput = FileHandle.nullDevice
        process.standardError = errors
        try process.run()
        var log = Data()
        var ready = false
        while !ready {
            let chunk = errors.fileHandleForReading.availableData
            if chunk.isEmpty { break }
            log.append(chunk)
            ready = String(decoding: log, as: UTF8.self).contains("\"record_ready\"")
        }
        // A helper that exited before recording has no reader left: writing would raise SIGPIPE.
        if ready { try input.fileHandleForWriting.write(contentsOf: Data("snapshot \(snapshot)\nstop\n".utf8)) }
        try input.fileHandleForWriting.close()
        log.append(errors.fileHandleForReading.readDataToEndOfFile())
        process.waitUntilExit()

        let stderr = String(decoding: log, as: UTF8.self)
        XCTAssertEqual(process.terminationStatus, 0, stderr)
        XCTAssertFalse(stderr.contains("Code=513"), stderr)
        XCTAssertGreaterThan(try Data(contentsOf: URL(fileURLWithPath: snapshot)).count, 0, stderr)
        XCTAssertTrue(FileManager.default.fileExists(atPath: video + ".timing.json"), stderr)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: output.path).sorted(),
                       ["frame.png", "run.mp4", "run.mp4.timing.json"])
    }

    private func makeDirectory() throws -> URL {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("replace-file-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        return directory
    }

    private func helperPath() throws -> String {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let candidates = [".build/debug/capture-helper", ".build/release/capture-helper"]
            .map { root.appendingPathComponent($0).path }
        return try XCTUnwrap(candidates.first { FileManager.default.isExecutableFile(atPath: $0) })
    }
}
