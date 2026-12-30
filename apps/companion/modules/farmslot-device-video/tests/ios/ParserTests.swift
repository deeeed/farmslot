import XCTest

@testable import FarmslotDeviceVideoCore

struct FrameVector: Decodable {
  struct Expect: Decodable {
    let kind: String
    let keyFrame, discontinuity, geometryTrusted, catchUp, focusTier: Bool?
    let resourceIndex, captureGen, geomGen, seq, width, height: Int?
    let capturePtsUs: UInt64?
    let payload, sps, pps, lengthPrefixed: String?
    let units: [String]?
    let codedSize: [Int]?
    let sizeAccepted: Bool?
  }
  let name, message: String
  let expect: Expect

  static func load() throws -> [FrameVector] {
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../test-vectors/stream-frames.json").standardized
    return try JSONDecoder().decode([FrameVector].self, from: Data(contentsOf: file))
  }
}

extension Data {
  init(hex: String) {
    let digits = Array(hex.utf8)
    self.init(
      stride(from: 0, to: digits.count, by: 2).map {
        UInt8(String(decoding: digits[$0..<$0 + 2], as: UTF8.self), radix: 16)!
      })
  }
  var hex: String { map { String(format: "%02x", $0) }.joined() }
}

final class ParserTests: XCTestCase {
  func testGoldenVectors() throws {
    let vectors = try FrameVector.load()
    XCTAssertGreaterThan(vectors.count, 35)
    for vector in vectors {
      // A slice with a non-zero start index, as a parser must also accept.
      let message = (Data([9, 9, 9]) + Data(hex: vector.message)).dropFirst(3)
      switch vector.expect.kind {
      case "ignored": XCTAssertNil(try StreamFrame.parse(message), vector.name)
      case "truncated":
        XCTAssertThrowsError(try StreamFrame.parse(message), vector.name) {
          XCTAssertTrue($0 is StreamFrame.Truncated, vector.name)
        }
      default:
        let frame = try XCTUnwrap(StreamFrame.parse(message), vector.name)
        checkHeader(frame, vector)
        checkUnits(frame, vector)
      }
    }
  }

  private func checkHeader(_ frame: StreamFrame, _ vector: FrameVector) {
    let expect = vector.expect
    XCTAssertEqual(
      [
        frame.keyFrame, frame.discontinuity, frame.geometryTrusted, frame.catchUp, frame.focusTier,
      ],
      [
        expect.keyFrame, expect.discontinuity, expect.geometryTrusted, expect.catchUp,
        expect.focusTier,
      ], vector.name)
    XCTAssertEqual(
      [
        frame.resourceIndex, frame.captureGen, frame.geomGen, frame.seq, frame.width, frame.height,
      ],
      [
        expect.resourceIndex, expect.captureGen, expect.geomGen, expect.seq, expect.width,
        expect.height,
      ], vector.name)
    XCTAssertEqual(frame.capturePtsUs, expect.capturePtsUs, vector.name)
    XCTAssertEqual(frame.payload.hex, expect.payload, vector.name)
  }

  private func checkUnits(_ frame: StreamFrame, _ vector: FrameVector) {
    let expect = vector.expect
    frame.payload.withUnsafeBytes { bytes in
      let unit = AccessUnit(bytes)
      let hex = { (range: Range<Int>) in Data(bytes[range]).hex }
      XCTAssertEqual(unit.sps.map(hex), expect.sps, vector.name)
      XCTAssertEqual(unit.pps.map(hex), expect.pps, vector.name)
      XCTAssertEqual(unit.units.map(hex), expect.units, vector.name)
      var avcc = Data(count: unit.lengthPrefixedBytes)
      avcc.withUnsafeMutableBytes { unit.writeLengthPrefixed(bytes, to: $0) }
      XCTAssertEqual(avcc.hex, expect.lengthPrefixed, vector.name)
      let size = unit.sps.flatMap {
        SequenceParameterSet(UnsafeRawBufferPointer(rebasing: bytes[$0]))
      }
      XCTAssertEqual(size.map { [$0.codedWidth, $0.codedHeight] }, expect.codedSize, vector.name)
      XCTAssertEqual(size?.sizeAccepted ?? false, expect.sizeAccepted, vector.name)
    }
  }

  /// Out-of-bounds reads trap, so surviving is the assertion.
  func testFuzz() throws {
    let seconds = Double(ProcessInfo.processInfo.environment["FUZZ_SECONDS"] ?? "") ?? 2
    let seeds = try FrameVector.load().map { Data(hex: $0.message) }
    var random = SystemRandomNumberGenerator()
    let end = Date().addingTimeInterval(seconds)
    var runs = 0
    while Date() < end {
      var message = seeds.randomElement(using: &random)!
      for _ in 0..<Int.random(in: 1...8, using: &random) where !message.isEmpty {
        let at = Int.random(in: 0..<message.count, using: &random)
        switch Int.random(in: 0..<4, using: &random) {
        case 0: message[at] = UInt8.random(in: 0...255, using: &random)
        case 1: message[at] ^= 1 << UInt8.random(in: 0..<8, using: &random)
        case 2: message = message.prefix(at)
        default: message.insert(contentsOf: [0, 0, 1, 0x67], at: at)
        }
      }
      // Half the time repair the length, so mutations reach the splitter and the SPS reader.
      if message.count >= 24, Bool.random(using: &random) {
        message[0] = 0xDE
        withUnsafeBytes(of: UInt32(message.count - 24).bigEndian) {
          message.replaceSubrange(20..<24, with: $0)
        }
      }
      runs += 1
      guard let frame = try? StreamFrame.parse(message) else { continue }
      frame.payload.withUnsafeBytes { bytes in
        let unit = AccessUnit(bytes)
        var avcc = Data(count: unit.lengthPrefixedBytes)
        avcc.withUnsafeMutableBytes { unit.writeLengthPrefixed(bytes, to: $0) }
        if let sps = unit.sps {
          _ = SequenceParameterSet(UnsafeRawBufferPointer(rebasing: bytes[sps]))
        }
      }
    }
    print("fuzz: \(runs) messages in \(seconds) s")
  }
}
