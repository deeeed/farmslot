import XCTest

@testable import FarmslotDeviceVideoCore

final class FrameMailboxTests: XCTestCase {
  private var mailbox = FrameMailbox()
  private var seq = 0

  private func send(
    key: Bool = false, catchUp: Bool = false, resource: Int = 0, bytes: Int = 100,
    trailing: Int = 0, discontinuity: Bool = false
  ) {
    seq += 1
    mailbox.receive(
      StreamFrame(
        keyFrame: key, discontinuity: discontinuity, geometryTrusted: true, catchUp: catchUp,
        focusTier: false, resourceIndex: resource, captureGen: 1, geomGen: 1, seq: seq, width: 0,
        height: 0, capturePtsUs: 0, payload: Data(count: bytes),
        messageBytes: StreamFrame.headerBytes + bytes + trailing), at: 0)
  }

  private func takeAll() -> [Int] {
    var taken: [Int] = []
    while let item = mailbox.take() {
      taken.append(item.frame.seq)
      mailbox.finished(item)
    }
    return taken
  }

  func testParksFromTheLatestKeyframeUntilArmed() {
    send()
    send(key: true)
    send()
    send(key: true, resource: 3)
    send(key: true)
    send()
    XCTAssertNil(mailbox.take())
    mailbox.arm(0)
    XCTAssertEqual(takeAll(), [5, 6])
    XCTAssertFalse(mailbox.shouldAskKeyframe)
    send(resource: 3)
    XCTAssertEqual(takeAll(), [])
  }

  func testParkedFramesAreOutsideTheBacklogCount() {
    send(key: true)
    for _ in 0..<30 { send() }
    mailbox.arm(0)
    XCTAssertEqual(takeAll().count, 31)
  }

  func testAParkOverflowAsksForAKeyframeOnceArmed() {
    send(key: true, bytes: FrameMailbox.parkLimit / 2)
    send(bytes: FrameMailbox.parkLimit / 2)
    XCTAssertEqual(mailbox.bytes, 0)
    send()
    mailbox.arm(0)
    XCTAssertEqual(takeAll(), [])
    XCTAssertTrue(mailbox.shouldAskKeyframe)
    send(key: true)
    XCTAssertFalse(mailbox.shouldAskKeyframe)
    XCTAssertEqual(takeAll(), [4])
  }

  func testTheNinthWaitingFrameDropsTheDeltasAndAsksOnlyOnceDrained() {
    mailbox.arm(0)
    send(key: true)
    for _ in 0..<7 { send() }
    XCTAssertEqual(mailbox.dropped, 0)
    send()
    XCTAssertEqual(mailbox.dropped, 8)
    XCTAssertFalse(mailbox.shouldAskKeyframe)
    XCTAssertEqual(takeAll(), [1])
    XCTAssertTrue(mailbox.shouldAskKeyframe)
    send()
    XCTAssertEqual(takeAll(), [])
    send(key: true)
    send()
    XCTAssertEqual(takeAll(), [11, 12])
  }

  func testFramesInTheDecoderCount() {
    mailbox.arm(0)
    send(key: true)
    for _ in 0..<7 { send() }
    let held = (0..<8).compactMap { _ in mailbox.take() }
    send()
    XCTAssertEqual(mailbox.dropped, 1)
    XCTAssertFalse(mailbox.shouldAskKeyframe)
    held.forEach { mailbox.finished($0) }
    XCTAssertTrue(mailbox.shouldAskKeyframe)
  }

  func testAReplayAndTheLiveFramesBehindItAreDecodedInFull() {
    mailbox.arm(0)
    send(key: true, catchUp: true)
    for _ in 0..<40 { send(catchUp: true) }
    for _ in 0..<20 { send() }
    XCTAssertEqual(takeAll().count, 61)
    XCTAssertEqual(mailbox.dropped, 0)
  }

  func testLiveFramesCountAgainOnceTheReplayIsTaken() {
    mailbox.arm(0)
    send(key: true, catchUp: true)
    for _ in 0..<10 { send() }
    _ = mailbox.take()
    for _ in 0..<8 { send() }
    XCTAssertEqual(mailbox.dropped, 0)
    send()
    XCTAssertEqual(mailbox.dropped, 9)
    XCTAssertEqual(takeAll().count, 10)
  }

  func testTheByteLimitHasNoExemption() {
    mailbox.arm(0)
    send(key: true, catchUp: true, bytes: 1 << 20)
    for _ in 0..<12 {
      send(catchUp: true, bytes: 1 << 20)
      XCTAssertLessThanOrEqual(mailbox.bytes, FrameMailbox.byteLimit)
    }
    XCTAssertEqual(takeAll(), [])
    XCTAssertTrue(mailbox.shouldAskKeyframe)
  }

  func testBytesBehindTheFrameCountBecauseTheyStayInMemory() {
    send(key: true, trailing: FrameMailbox.parkLimit)
    XCTAssertEqual(mailbox.bytes, 0)
    mailbox.arm(0)
    send(key: true, trailing: FrameMailbox.byteLimit)
    XCTAssertEqual(takeAll(), [])
  }

  func testNothingIsAskedForBeforeArm() {
    send()
    XCTAssertFalse(mailbox.shouldAskKeyframe)
    mailbox.arm(0)
    XCTAssertTrue(mailbox.shouldAskKeyframe)
  }

  func testCountsNewSourcesAndBreaksInTheNumbering() {
    mailbox.arm(0)
    send(key: true)
    send()
    seq += 1
    send(key: true, discontinuity: true)
    XCTAssertEqual([mailbox.seqGaps, mailbox.discontinuities], [1, 1])
  }

  func testAKeyframeReplacesWhatWaitsAheadOfIt() {
    mailbox.arm(0)
    send(key: true)
    send()
    send(key: true)
    send()
    XCTAssertEqual(takeAll(), [3, 4])
  }

  func testALostDecoderKeepsAWaitingKeyframeButNotADelta() {
    mailbox.arm(0)
    send(key: true)
    send()
    _ = mailbox.take()
    mailbox.decoderLost()
    XCTAssertEqual(takeAll(), [])
    XCTAssertTrue(mailbox.shouldAskKeyframe)
    send(key: true)
    send()
    mailbox.decoderLost()
    XCTAssertEqual(takeAll(), [3, 4])
  }
}
