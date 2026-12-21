import Foundation
import XCTest
@testable import capture_helper

final class ReplaceFileTests: XCTestCase {
    func testReplacesTheFileAndLeavesNoStagingFileBesideIt() throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("replace-file-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let target = directory.appendingPathComponent("frame.png")
        try Data("old".utf8).write(to: target)

        try replaceFile(at: target, with: Data("new".utf8))

        XCTAssertEqual(try Data(contentsOf: target), Data("new".utf8))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path), ["frame.png"])
        let mode = try FileManager.default.attributesOfItem(atPath: target.path)[.posixPermissions] as? Int
        XCTAssertEqual(mode, 0o644)
    }

    func testMissingDirectoryFailsWithoutLeavingAFile() {
        let target = FileManager.default.temporaryDirectory
            .appendingPathComponent("replace-file-missing-\(UUID().uuidString)/frame.png")
        XCTAssertThrowsError(try replaceFile(at: target, with: Data("x".utf8)))
        XCTAssertFalse(FileManager.default.fileExists(atPath: target.path))
    }
}
