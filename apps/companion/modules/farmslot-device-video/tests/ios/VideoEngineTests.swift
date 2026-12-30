import AVFoundation
import XCTest

@testable import FarmslotDeviceVideoCore

/// Real encoder, real decoder, real display layer.
final class VideoEngineTests: XCTestCase {
  private let lock = NSLock()
  private var events: [VideoEvent] = []
  private var engine: VideoEngine!
  private let host = CALayer()

  @MainActor override func setUp() async throws {
    host.frame = CGRect(x: 0, y: 0, width: 200, height: 400)
    showHost(host)
    makeEngine()
  }

  @MainActor override func tearDown() async throws {
    engine.stop()
    host.removeFromSuperlayer()
  }

  @MainActor private func makeEngine() {
    events = []
    engine = VideoEngine { [weak self] event in
      guard let self else { return }
      self.lock.withLock { self.events.append(event) }
    }
    engine.display.attach(to: host)
  }

  // MARK: What happened

  private var seen: [VideoEvent] { lock.withLock { events } }
  private var pictures: [PictureIdentity] {
    seen.compactMap { if case .painted(let picture) = $0 { picture } else { nil } }
  }
  private var keyframeRequests: Int {
    seen.filter { if case .needKeyframe = $0 { true } else { false } }.count
  }
  private var suspensions: Int {
    seen.filter { if case .inputSuspended = $0 { true } else { false } }.count
  }
  private var errors: [Int] {
    seen.compactMap { if case .decodeError(_, let code) = $0 { code } else { nil } }
  }
  private func stat(_ name: String) -> Int {
    seen.reversed().compactMap { event -> Int? in
      if case .progress(let stats) = event { stats[name] as? Int } else { nil }
    }.first ?? 0
  }

  private func wait(_ what: String, seconds: Double = 5, until done: () -> Bool) async throws {
    let end = now() + seconds
    while !done() {
      guard now() < end else { return XCTFail("Timed out: \(what). Seen: \(seen)") }
      try await Task.sleep(nanoseconds: 5_000_000)
    }
  }

  private func pause(_ seconds: Double) async throws {
    try await Task.sleep(nanoseconds: UInt64(seconds * 1e9))
  }

  /// Sends at 60 fps by the clock: a busy host's sleeps run long.
  private func stream(_ clip: Clip, frames: Int, _ header: Clip.Header = .init()) async throws {
    let start = ProcessInfo.processInfo.systemUptime
    for sent in 1...frames {
      engine.receive(try clip.message(key: false, header))
      let next = start + Double(sent) / 60
      try await pause(max(0, next - ProcessInfo.processInfo.systemUptime))
    }
  }

  // MARK: Tests

  func testEveryFrameIsDecodedAndTheSizeIsTheCroppedOne() async throws {
    // 498 wide is coded as 512 and cropped.
    let clip = try Clip(width: 498, height: 1080)
    engine.arm(2)
    engine.receive(try clip.message(key: true))
    try await stream(clip, frames: 59)
    try await wait("60 decoded") { self.stat("decoded") == 60 }
    XCTAssertEqual(
      pictures,
      [
        PictureIdentity(captureGen: 1, geomGen: 1, geometryTrusted: true, width: 498, height: 1080)
      ])
    XCTAssertEqual([stat("received"), stat("dropped"), keyframeRequests, errors.count], [60, 0, 0, 0])
  }

  @MainActor func testAKeyframeAheadOfArmPaintsWithoutARequest() async throws {
    let clip = try Clip(width: 128, height: 256)
    for attempt in 0..<100 {
      if attempt > 0 {
        engine.stop()
        makeEngine()
      }
      engine.receive(try clip.message(key: true))
      engine.arm(2)
      try await wait("attempt \(attempt)") { !self.pictures.isEmpty }
      XCTAssertEqual(keyframeRequests, 0)
    }
  }

  @MainActor func testEachGenerationGetsANewConfirmedLayerAfterInputStops() async throws {
    engine.arm(2)
    let portrait = try Clip(width: 200, height: 400)
    let landscape = try Clip(width: 400, height: 200)
    engine.receive(try portrait.message(key: true))
    try await wait("portrait") { self.pictures.count == 1 }
    let first = host.sublayers?.first
    engine.receive(try landscape.message(key: true, .init(geomGen: 2)))
    try await wait("landscape") { self.pictures.count == 2 }
    XCTAssertEqual(host.sublayers?.count, 1)
    XCTAssertFalse(host.sublayers?.first === first)
    // The same picture size with another generation or trust is a new picture too.
    engine.receive(try landscape.message(key: false, .init(captureGen: 2, geomGen: 2)))
    try await wait("generation") { self.pictures.count == 3 }
    engine.receive(try landscape.message(key: false, .init(captureGen: 2, geomGen: 2, trusted: false)))
    try await wait("trust") { self.pictures.count == 4 }
    XCTAssertEqual(pictures.map(\.width), [200, 400, 400, 400])
    let order = seen.compactMap { event -> String? in
      switch event {
      case .painted: "painted"
      case .inputSuspended: "suspended"
      default: nil
      }
    }
    XCTAssertEqual(
      order,
      ["painted", "suspended", "painted", "suspended", "painted", "suspended", "painted"])
  }

  @MainActor func testWithoutConfirmationInputStaysSuspendedAndTheAttemptEnds() async throws {
    engine.arm(2)
    let clip = try Clip(width: 200, height: 400)
    engine.receive(try clip.message(key: true))
    try await wait("first picture") { self.pictures.count == 1 }
    engine.display.withholdsReady = true
    engine.receive(try clip.message(key: true, .init(geomGen: 2)))
    try await wait("the end", seconds: 8) { !self.errors.isEmpty }
    XCTAssertEqual(errors, [PlayerFailure.unconfirmedPicture.rawValue])
    XCTAssertEqual([pictures.count, suspensions, keyframeRequests], [1, 1, 3])
  }

  /// Six frames arrive in 100 ms, fewer than the limit however slowly the host decodes them.
  func testAShortStallLosesNothing() async throws {
    let clip = try Clip(width: 200, height: 400)
    engine.arm(2)
    engine.receive(try clip.message(key: true))
    try await wait("first picture") { !self.pictures.isEmpty }
    engine.queue.async { Thread.sleep(forTimeInterval: 0.1) }
    try await stream(clip, frames: 6)
    try await wait("all decoded") { self.stat("decoded") == 7 }
    XCTAssertEqual([stat("dropped"), keyframeRequests], [0, 0])
  }

  func testALongStallAsksOnceAndRecovers() async throws {
    let clip = try Clip(width: 200, height: 400)
    engine.arm(2)
    engine.receive(try clip.message(key: true))
    try await wait("first picture") { !self.pictures.isEmpty }
    engine.queue.async { Thread.sleep(forTimeInterval: 2) }
    try await stream(clip, frames: 119)
    try await wait("a request") { self.keyframeRequests == 1 }
    let before = stat("decoded")
    engine.receive(try clip.message(key: true))
    try await stream(clip, frames: 5)
    try await wait("video again") { self.stat("decoded") >= before + 6 }
    XCTAssertEqual([keyframeRequests, errors.count], [1, 0])
  }

  func testAFrameWithoutAPictureIsAnErrorAndAKeyframeRecovers() async throws {
    let clip = try Clip(width: 200, height: 400)
    engine.arm(2)
    engine.receive(try clip.message(key: true))
    try await wait("first picture") { !self.pictures.isEmpty }
    engine.receive(
      Clip.envelope(
        Data(repeating: 1, count: 40), key: false, .init(), size: (0, 0), seq: 0))
    try await wait("the error") { self.errors.count == 1 }
    try await wait("the request") { self.keyframeRequests == 1 }
    engine.receive(try clip.message(key: true, .init(geomGen: 5)))
    try await wait("video again") { self.pictures.last?.geomGen == 5 }
  }

  func testACorruptKeyframeIsAnErrorAndTheNextOneRecovers() async throws {
    let clip = try Clip(width: 200, height: 400)
    engine.arm(2)
    engine.receive(try clip.message(key: true))
    try await wait("first picture") { !self.pictures.isEmpty }
    // An SPS whose size is out of bounds.
    let oversize = try XCTUnwrap(FrameVector.load().first { $0.name == "oversize width" })
    let payload = try XCTUnwrap(oversize.expect.payload)
    engine.receive(
      Clip.envelope(Data(hex: payload), key: true, .init(), size: (0, 0), seq: 0))
    try await wait("the error") { self.errors.count == 1 }
    try await wait("the request") { self.keyframeRequests == 1 }
    let before = stat("painted")
    engine.receive(try clip.message(key: true))
    try await wait("video again") { self.stat("painted") > before }
  }

  func testCorruptDeltasNeverCrashAndAKeyframeRecovers() async throws {
    let clip = try Clip(width: 200, height: 400)
    engine.arm(2)
    engine.receive(try clip.message(key: true))
    for _ in 0..<20 {
      var message = try clip.message()
      for at in stride(from: 32, to: message.count, by: 3) { message[at] ^= 0x5A }
      engine.receive(message)
      try await pause(1 / 60)
    }
    engine.receive(try clip.message(key: true, .init(geomGen: 9)))
    try await wait("video again") { self.pictures.last?.geomGen == 9 }
  }

  func testATruncatedMessageEndsTheAttempt() async throws {
    let clip = try Clip(width: 200, height: 400)
    engine.arm(2)
    engine.receive(try clip.message(key: true).dropLast())
    try await wait("the end") { !self.errors.isEmpty }
    XCTAssertEqual(errors, [PlayerFailure.truncatedMessage.rawValue])
  }

  func testAKeyframeWithoutItsPpsAsksForAnother() async throws {
    engine.arm(2)
    let vector = try XCTUnwrap(FrameVector.load().first { $0.name == "missing PPS" })
    let payload = try XCTUnwrap(vector.expect.payload)
    engine.receive(Clip.envelope(Data(hex: payload), key: true, .init(), size: (0, 0), seq: 0))
    try await wait("a request") { self.keyframeRequests == 1 }
    XCTAssertEqual(errors, [])
  }

  @MainActor func testBackgroundDropsTheDecoderWithoutAnError() async throws {
    let clip = try Clip(width: 200, height: 400)
    engine.arm(2)
    engine.receive(try clip.message(key: true))
    try await wait("first picture") { !self.pictures.isEmpty }
    engine.setActive(false)
    try await stream(clip, frames: 20)
    XCTAssertEqual([keyframeRequests, errors.count], [0, 0])
    engine.setActive(true)
    try await wait("a request") { self.keyframeRequests == 1 }
    engine.receive(try clip.message(key: true, .init(geomGen: 5)))
    try await wait("video again") { self.pictures.last?.geomGen == 5 }
  }

  @MainActor func testAViewThatComesLateOrAgainShowsTheLastPicture() async throws {
    engine.display.detach()
    let clip = try Clip(width: 200, height: 400)
    engine.arm(2)
    engine.receive(try clip.message(key: true))
    try await pause(0.3)
    XCTAssertEqual(pictures, [])
    engine.display.attach(to: host)
    try await wait("late view") { self.pictures.count == 1 }
    engine.display.detach()
    try await wait("input stops") { self.suspensions == 1 }
    engine.display.attach(to: host)
    try await wait("same view again") { self.pictures.count == 2 }
  }

  func testAStillScreenIsNotAFailure() async throws {
    let clip = try Clip(width: 200, height: 400)
    engine.arm(2)
    engine.receive(try clip.message(key: true))
    let seconds = Double(ProcessInfo.processInfo.environment["STILL_SECONDS"] ?? "") ?? 4
    try await pause(seconds)
    XCTAssertEqual([pictures.count, errors.count, keyframeRequests, suspensions], [1, 0, 0, 0])
  }

  @MainActor func testFiftyAttemptsLeaveNoEngineBehind() async throws {
    let clip = try Clip(width: 200, height: 400)
    var engines: [Weak] = []
    for attempt in 0..<50 {
      if attempt > 0 {
        engine.stop()
        makeEngine()
      }
      engines.append(Weak(engine))
      engine.arm(2)
      engine.receive(try clip.message(key: true))
      try await wait("attempt \(attempt)") { !self.pictures.isEmpty }
    }
    engine.stop()
    makeEngine()
    try await wait("every engine gone") { engines.allSatisfy { $0.engine == nil } }
  }

  private struct Weak {
    weak var engine: VideoEngine?
    init(_ engine: VideoEngine) { self.engine = engine }
  }
}
