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

    private func admit(_ relay: ServeRelay, _ line: ServeLine) -> Data? {
        guard relay.offer({ [line] }) else { return nil }
        return relay.nextForward()
    }

    private func request(_ id: Int) -> ServeLine { .line(Data(#"{"id":\#(id),"op":"list"}"#.utf8)) }
    private func response(_ id: Any) -> Data { jsonLineData(["type": "response", "id": id, "ok": true, "result": [:]]) }

    func testRelayRejectsAnswersThatDoNotMatchTheOldestPendingRequest() throws {
        for wrong in [2, "1", NSNull(), true, 1.5] as [Any] {
            let relay = try makeRelay(Output())
            XCTAssertNotNil(admit(relay, request(1)))
            XCTAssertNotNil(admit(relay, request(2)))
            XCTAssertThrowsError(try relay.receive(response(wrong)), "\(wrong)")
        }
        let relay = try makeRelay(Output())
        XCTAssertThrowsError(try relay.receive(response(1)), "nothing pending")
        XCTAssertNotNil(admit(relay, request(1)))
        for malformed in [["id": 1], ["id": 1, "ok": true], ["id": 1, "ok": false], ["ok": true, "result": [:]]] as [[String: Any]] {
            XCTAssertThrowsError(try relay.receive(jsonLineData(malformed.merging(["type": "response"]) { $1 })), "\(malformed)")
        }
        XCTAssertThrowsError(try relay.receive(jsonLineData(["type": "hello", "protocol": ServeProtocol.capability])))
        XCTAssertThrowsError(try ServeRelay(output: { _ in true }).receive(response(1)), "answer before hello")
    }

    func testRelayKeepsLocalRejectionsInRequestOrderAndFailsWhatIsLeft() throws {
        let output = Output()
        let relay = try makeRelay(output)
        XCTAssertNotNil(admit(relay, request(1)))
        XCTAssertNil(admit(relay, .oversized))
        XCTAssertNotNil(admit(relay, request(3)))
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
        XCTAssertNil(admit(relay, request(4)), "nothing is forwarded after the connection failed")
    }

    func testHelloWakesAnIntakeBlockedBehindLocalRejections() throws {
        let relay = ServeRelay(window: 1, output: { _ in true })
        let lines = [ServeLine.oversized, request(2)]
        XCTAssertTrue(relay.offer { lines })
        let forwarded = expectation(description: "request 2 forwarded")
        DispatchQueue.global().async {
            if relay.nextForward() != nil { forwarded.fulfill() }
        }
        let deadline = Date().addingTimeInterval(2)
        while !relay.isBlockedOnWindow && Date() < deadline { usleep(1000) }
        XCTAssertTrue(relay.isBlockedOnWindow)
        try relay.receive(jsonLineData(["type": "hello", "protocol": ServeProtocol.capability]))
        wait(for: [forwarded], timeout: 2)
    }

    func testCloseAnswersOfferedLinesThatWereNeverForwardedAndDropsLateSuccesses() throws {
        let output = Output()
        let relay = try makeRelay(window: 1, output)
        let lines = [request(1), request(2), .oversized]
        XCTAssertTrue(relay.offer { lines })
        XCTAssertNotNil(relay.nextForward())
        relay.close(code: "cancelled", message: "stopped", fatal: false)
        try relay.receive(response(1))
        XCTAssertNil(relay.nextForward())
        XCTAssertEqual(output.lines.dropFirst().map { $0["id"] as? Int }, [1, 2, nil])
        XCTAssertEqual(
            output.lines.dropFirst().map { ($0["error"] as? [String: Any])?["code"] as? String },
            ["cancelled", "cancelled", "request_too_large"]
        )
    }

    func testStopTakesEffectBeforeTheRelayCloses() throws {
        let output = Output()
        let relay = try makeRelay(output)
        XCTAssertNotNil(admit(relay, request(1)))
        relay.requestStop()
        try relay.receive(response(1))
        XCTAssertEqual(output.lines.count, 1, "an answer that arrives after the signal is not passed on")
        XCTAssertFalse(relay.offer { XCTFail("stdin was read after the stop"); return [] })
        relay.close(code: "cancelled", message: "stopped", fatal: false)
        XCTAssertEqual(output.lines.last?["id"] as? Int, 1)
        XCTAssertEqual((output.lines.last?["error"] as? [String: Any])?["code"] as? String, "cancelled")
    }

    func testSignalDuringEOFCompletionIsACancelledCleanExit() throws {
        let output = Output()
        let relay = try makeRelay(output)
        XCTAssertNotNil(admit(relay, request(1)))
        relay.requestStop()
        try relay.receive(response(1))
        XCTAssertEqual(relay.finish(inputEnded: true, brokerExit: 0, detail: "session ended"), 0)
        XCTAssertEqual(output.lines.count, 2)
        XCTAssertEqual((output.lines.last?["error"] as? [String: Any])?["code"] as? String, "cancelled")
    }

    func testSignalAfterAFatalCloseKeepsTheFailureStatus() throws {
        let output = Output()
        let relay = try makeRelay(output)
        XCTAssertNotNil(admit(relay, request(1)))
        relay.close(code: "input_failed", message: "cannot read stdin", fatal: true)
        relay.requestStop()
        XCTAssertEqual(relay.finish(inputEnded: false, brokerExit: nil, detail: "connection closed"), 1)
        XCTAssertEqual(output.lines.count, 3)
        XCTAssertEqual(output.lines.last?["type"] as? String, "fatal")
    }

    func testLinesBeingReadWhenTheConnectionFailsAreAnsweredBeforeTheFatalLine() throws {
        let output = Output()
        let relay = try makeRelay(output)
        let reading = DispatchSemaphore(value: 0), release = DispatchSemaphore(value: 0)
        let lines = [request(1), request(2)]
        DispatchQueue.global().async {
            _ = relay.offer {
                reading.signal()
                release.wait()
                return lines
            }
        }
        reading.wait()
        let closed = expectation(description: "relay closed")
        let early = expectation(description: "closed while stdin was being read")
        early.isInverted = true
        DispatchQueue.global().async {
            relay.close(code: "broker_disconnected", message: "gone", fatal: true)
            early.fulfill()
            closed.fulfill()
        }
        wait(for: [early], timeout: 0.1)
        release.signal()
        wait(for: [closed], timeout: 2)
        XCTAssertEqual(output.lines.dropFirst().map { $0["id"] as? Int }, [1, 2, nil])
        XCTAssertEqual(output.lines.last?["type"] as? String, "fatal")
    }

    func testStdinIsNotReadAfterTheConnectionFailed() throws {
        let relay = try makeRelay(Output())
        relay.close(code: "broker_disconnected", message: "gone", fatal: true)
        XCTAssertFalse(relay.offer { XCTFail("stdin was read after the failure"); return [] })
    }

    func testStringIdsAreComparedByBytes() throws {
        let composed = "\u{e9}", decomposed = "e\u{301}"
        XCTAssertEqual(composed, decomposed, "Swift treats them as one string")
        XCTAssertEqual(Set([ServeID.string(composed), .string(decomposed)]).count, 2)
        let relay = try makeRelay(Output())
        XCTAssertNotNil(admit(relay, .line(Data("{\"id\":\"\(composed)\",\"op\":\"list\"}".utf8))))
        XCTAssertThrowsError(try relay.receive(response(decomposed)))
        XCTAssertNoThrow(try relay.receive(response(composed)))
    }

    func testOversizedErrorsAreReplacedByABoundedAnswer() throws {
        let huge = String(repeating: "x", count: ServeProtocol.maxResponseBytes)
        let line = serveFailureLine(id: .integer(1), error: ["code": "window_not_found", "message": huge])
        XCTAssertLessThan(line.count, 1024)
        let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: line) as? [String: Any])
        XCTAssertEqual(object["id"] as? Int, 1)
        XCTAssertEqual((object["error"] as? [String: Any])?["code"] as? String, "response_too_large")
    }

    func testRelayWindowBlocksUntilAnAnswerArrives() throws {
        let relay = try makeRelay(window: 1, Output())
        XCTAssertNotNil(admit(relay, request(1)))
        let admitted = expectation(description: "second request admitted")
        let early = expectation(description: "admitted while the window was full")
        early.isInverted = true
        let next = request(2)
        DispatchQueue.global().async {
            _ = self.admit(relay, next)
            early.fulfill()
            admitted.fulfill()
        }
        wait(for: [early], timeout: 0.1)
        try relay.receive(response(1))
        wait(for: [admitted], timeout: 2)
    }
}
