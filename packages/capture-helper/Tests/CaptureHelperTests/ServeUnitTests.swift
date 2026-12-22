import Foundation
import XCTest
@testable import capture_helper

final class ServeUnitTests: XCTestCase {
    private func rejection(_ line: String) -> ServeRejection? {
        guard case .failure(let rejection) = ServeRequest.parse(Data(line.utf8)) else { return nil }
        return rejection
    }

    func testParseMapsParamsToTheSameConfigAsTheOneShotCommands() throws {
        let snapshot = try ServeRequest.parse(Data(#"{"id":"a","op":"snapshot","params":{"windowName":"mm-1","appName":"Simulator","output":"/tmp/a.png"}}"#.utf8)).get()
        XCTAssertEqual(snapshot.id, .string("a"))
        XCTAssertEqual(snapshot.config.command, .snapshot)
        XCTAssertEqual(snapshot.config.initialNames, ["mm-1"])
        XCTAssertEqual(snapshot.config.initialAppName, "Simulator")
        XCTAssertEqual(snapshot.config.outputPath, "/tmp/a.png")

        let resolve = try ServeRequest.parse(Data(#"{"id":7,"op":"resolve","params":{"windowId":42}}"#.utf8)).get()
        XCTAssertEqual(resolve.id, .integer(7))
        XCTAssertEqual(resolve.config.initialWindowId, 42)

        let list = try ServeRequest.parse(Data(#"{"id":8,"op":"list","params":{"onScreen":true,"capturable":true}}"#.utf8)).get()
        XCTAssertTrue(list.config.listOnScreenOnly && list.config.listCapturableOnly)
        XCTAssertNoThrow(try ServeRequest.parse(Data(#"{"id":9,"op":"list"}"#.utf8)).get())
    }

    func testParseRejectsMalformedRequestsAndKeepsTheIdWhenItIsUsable() {
        let cases: [(String, ServeID?, String)] = [
            ("not json", nil, "invalid_json"),
            (#"{"id":1,"op":"list""#, nil, "invalid_json"),
            ("[1]", nil, "invalid_request"),
            (#"{"op":"list"}"#, nil, "invalid_request"),
            (#"{"id":true,"op":"list"}"#, nil, "invalid_request"),
            (#"{"id":"","op":"list"}"#, nil, "invalid_request"),
            (#"{"id":"\#(String(repeating: "x", count: 129))","op":"list"}"#, nil, "invalid_request"),
            (#"{"id":1}"#, .integer(1), "invalid_request"),
            (#"{"id":1,"op":"list","extra":1}"#, .integer(1), "invalid_request"),
            (#"{"id":1,"op":"record"}"#, .integer(1), "unknown_op"),
            (#"{"id":1,"op":"list","params":[]}"#, .integer(1), "invalid_params"),
            (#"{"id":1,"op":"list","params":{"onscreen":true}}"#, .integer(1), "invalid_params"),
            (#"{"id":1,"op":"list","params":{"onScreen":1}}"#, .integer(1), "invalid_params"),
            (#"{"id":1,"op":"resolve"}"#, .integer(1), "invalid_params"),
            (#"{"id":1,"op":"resolve","params":{"windowId":-1}}"#, .integer(1), "invalid_params"),
            (#"{"id":1,"op":"resolve","params":{"windowId":1,"pid":2}}"#, .integer(1), "invalid_params"),
            (#"{"id":1,"op":"resolve","params":{"pid":2,"appName":"A"}}"#, .integer(1), "invalid_params"),
            (#"{"id":1,"op":"snapshot","params":{"windowId":1}}"#, .integer(1), "invalid_params"),
            (#"{"id":1,"op":"snapshot","params":{"windowId":1,"output":"rel.png"}}"#, .integer(1), "invalid_params"),
            (#"{"id":1,"op":"snapshot","params":{"output":"/tmp/a.png"}}"#, .integer(1), "invalid_params")
        ]
        for (line, id, code) in cases {
            let rejected = rejection(line)
            XCTAssertEqual(rejected?.code, code, line)
            XCTAssertEqual(rejected?.id, id, line)
        }
    }

    func testSplitterBoundsLinesAndResumesAfterAnOversizedOne() {
        var splitter = ServeLineSplitter(maxBytes: 4)
        XCTAssertEqual(splitter.feed(Data("ab".utf8)), [])
        XCTAssertEqual(splitter.feed(Data("cd\n\r\n \nx".utf8)), [.line(Data("abcd".utf8))])
        // Reported as soon as the limit is passed, once, without waiting for a newline.
        XCTAssertEqual(splitter.feed(Data("yzzz".utf8)), [.oversized])
        XCTAssertEqual(splitter.feed(Data("zzzzzzzz".utf8)), [])
        XCTAssertEqual(splitter.feed(Data("z\nok\nend".utf8)), [.line(Data("ok".utf8))])
        XCTAssertEqual(splitter.finish(), .line(Data("end".utf8)))
        XCTAssertNil(splitter.finish())
    }

    private final class Output: @unchecked Sendable {
        private let lock = NSLock()
        private var data = Data()
        func write(_ chunk: Data) -> Bool { lock.withLock { data.append(chunk) }; return true }
        var lines: [[String: Any]] {
            lock.withLock { data }.split(separator: 0x0A).compactMap {
                (try? JSONSerialization.jsonObject(with: Data($0))) as? [String: Any]
            }
        }
    }

    private func makeRelay(window: Int = 32, _ output: Output) throws -> ServeRelay {
        let relay = ServeRelay(window: window, output: output.write)
        try relay.receive(jsonLineData(["type": "hello", "protocol": ServeProtocol.capability]))
        return relay
    }

    private func request(_ id: Int) -> ServeLine { .line(Data(#"{"id":\#(id),"op":"list"}"#.utf8)) }
    private func response(_ id: Any) -> Data { jsonLineData(["type": "response", "id": id, "ok": true, "result": [:]]) }

    func testRelayRejectsAnswersThatDoNotMatchTheOldestPendingRequest() throws {
        for wrong in [2, "1", NSNull()] as [Any] {
            let relay = try makeRelay(Output())
            XCTAssertNotNil(relay.admit(request(1)))
            XCTAssertNotNil(relay.admit(request(2)))
            XCTAssertThrowsError(try relay.receive(response(wrong)), "\(wrong)")
        }
        let relay = try makeRelay(Output())
        XCTAssertThrowsError(try relay.receive(response(1)), "nothing pending")
        XCTAssertThrowsError(try relay.receive(jsonLineData(["type": "hello", "protocol": ServeProtocol.capability])))
        XCTAssertThrowsError(try ServeRelay(output: { _ in true }).receive(response(1)), "answer before hello")
    }

    func testRelayKeepsLocalRejectionsInRequestOrderAndFailsWhatIsLeft() throws {
        let output = Output()
        let relay = try makeRelay(output)
        XCTAssertNotNil(relay.admit(request(1)))
        XCTAssertNil(relay.admit(.oversized))
        XCTAssertNotNil(relay.admit(request(3)))
        XCTAssertEqual(output.lines.count, 1, "only hello until request 1 is answered")

        try relay.receive(response(1))
        XCTAssertEqual(output.lines.count, 3)
        XCTAssertEqual(output.lines[1]["id"] as? Int, 1)
        XCTAssertEqual((output.lines[2]["error"] as? [String: Any])?["code"] as? String, "request_too_large")
        XCTAssertFalse(relay.isDrained)

        relay.close(code: "broker_disconnected", message: "gone", fatal: true)
        XCTAssertEqual(output.lines[3]["id"] as? Int, 3)
        XCTAssertEqual((output.lines[3]["error"] as? [String: Any])?["code"] as? String, "broker_disconnected")
        XCTAssertEqual(output.lines[4]["type"] as? String, "fatal")
        XCTAssertNil(relay.admit(request(4)), "nothing is forwarded after the connection failed")
    }

    func testRelayWindowBlocksUntilAnAnswerArrives() throws {
        let relay = try makeRelay(window: 1, Output())
        XCTAssertNotNil(relay.admit(request(1)))
        let admitted = expectation(description: "second request admitted")
        let early = expectation(description: "admitted while the window was full")
        early.isInverted = true
        let next = request(2)
        DispatchQueue.global().async {
            _ = relay.admit(next)
            early.fulfill()
            admitted.fulfill()
        }
        wait(for: [early], timeout: 0.1)
        try relay.receive(response(1))
        wait(for: [admitted], timeout: 2)
    }
}
