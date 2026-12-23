import Darwin
import Foundation
import XCTest
@testable import capture_helper

final class OutputRootsTests: XCTestCase {
    private var base = ""
    private var root = ""

    override func setUpWithError() throws {
        // Named through /tmp, a link: roots and outputs are compared by real path.
        base = "/tmp/ch-roots-\(UUID().uuidString.prefix(8))"
        root = base + "/task"
        for directory in [root + "/artifacts", base + "/task-other", base + "/outside"] {
            try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
        }
    }

    override func tearDownWithError() throws {
        try FileManager.default.removeItem(atPath: base)
    }

    private func authorize(_ path: String, roots: String? = nil) throws -> String {
        let value = try roots ?? String(decoding: JSONEncoder().encode([root, base + "/absent"]), as: UTF8.self)
        return try OutputRoots.authorize(URL(fileURLWithPath: path), environment: [OutputRoots.environmentKey: value]).path
    }

    private func assertRefused(_ path: String, code: String = "output_not_allowed", roots: String? = nil, line: UInt = #line) {
        XCTAssertThrowsError(try authorize(path, roots: roots), line: line) {
            XCTAssertEqual(errorCode(for: $0), code, line: line)
        }
    }

    func testAllowsPathsInsideARootAndReturnsTheRealPath() throws {
        XCTAssertEqual(try authorize(root + "/run.mp4"), "/private" + root + "/run.mp4")
        XCTAssertEqual(try authorize(root + "/new/deep/run.mp4"), "/private" + root + "/new/deep/run.mp4")
        XCTAssertEqual(try authorize("/private" + root + "/artifacts/a.png"), "/private" + root + "/artifacts/a.png")
        // A root given as a link, as the blind boundary names its temp directory.
        XCTAssertEqual(symlink(root, base + "/link"), 0)
        XCTAssertEqual(try authorize(root + "/a.png", roots: "[\"\(base)/link\"]"), "/private" + root + "/a.png")
        XCTAssertEqual(try authorize(base + "/outside/a.png", roots: "[\"/\"]"), "/private" + base + "/outside/a.png")
    }

    func testRefusesPathsThatLeaveTheRoots() throws {
        assertRefused(base + "/outside/run.mp4")
        assertRefused(base + "/task-other/run.mp4")
        assertRefused(root + "/../outside/run.mp4")
        assertRefused(root + "/missing/../../outside/run.mp4")
        assertRefused(base + "/absent/run.mp4")
        assertRefused(root)
    }

    func testRefusesLinksOutOfTheRoot() throws {
        XCTAssertEqual(symlink(base + "/outside", root + "/dir"), 0)
        XCTAssertEqual(symlink(base + "/not-there", root + "/dangling"), 0)
        XCTAssertEqual(symlink(base + "/outside/new.mp4", root + "/file.mp4"), 0)
        try Data("kept".utf8).write(to: URL(fileURLWithPath: base + "/outside/kept.png"))
        XCTAssertEqual(link(base + "/outside/kept.png", root + "/hard.png"), 0)
        for name in ["dir/run.mp4", "dangling/run.mp4", "file.mp4", "hard.png"] {
            assertRefused(root + "/" + name)
        }
    }

    func testMalformedRootsRefuseAndAnAbsentVariableDoesNotLimit() throws {
        for roots in ["", root, "[\"relative\"]", "{}"] {
            assertRefused(root + "/run.mp4", code: "setup_failed", roots: roots)
        }
        assertRefused(root + "/run.mp4", roots: "[]")
        let url = URL(fileURLWithPath: base + "/outside/run.mp4")
        XCTAssertEqual(try OutputRoots.authorize(url, environment: [:]), url)
    }

    func testOnlyWritingCommandsNeedABrokerThatKnowsRoots() {
        let old = BrokerHello(protocolVersion: 1, brokerVersion: "2.1.0", brokerPid: 1, capabilities: ["serve_ndjson_v1"])
        let current = BrokerHello(protocolVersion: 1, brokerVersion: "x", brokerPid: 1, capabilities: BuildInfo.capabilities)
        let limited = [OutputRoots.environmentKey: "[]"]
        for command in [CommandMode.record, .snapshot, .serve, .list, .doctor, .capture] {
            var config = Config()
            config.command = command
            let writes = [.record, .snapshot, .serve].contains(command)
            XCTAssertEqual(missingOutputRootsError(config, hello: old, environment: limited)?.code, writes ? "capture_busy" : nil)
            XCTAssertNil(missingOutputRootsError(config, hello: old, environment: [:]))
            XCTAssertNil(missingOutputRootsError(config, hello: current, environment: limited))
        }
    }
}
