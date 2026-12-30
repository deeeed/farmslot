import Foundation

/// The coded picture size an SPS declares (ITU-T H.264, 7.3.2.1.1), read before a decoder sees it.
struct SequenceParameterSet {
  static let codedBounds = 2...8192
  private static let highProfiles: Set<Int> = [
    100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135,
  ]

  let codedWidth: Int
  let codedHeight: Int

  var sizeAccepted: Bool {
    Self.codedBounds.contains(codedWidth) && Self.codedBounds.contains(codedHeight)
  }

  /// Nil when the unit ends early or holds an impossible value.
  init?(_ nal: UnsafeRawBufferPointer) {
    var bits = BitReader(nal)
    guard let profile = bits.read(24).map({ $0 >> 16 }), bits.golomb() != nil else { return nil }
    if Self.highProfiles.contains(profile), !Self.skipHighProfile(&bits) { return nil }
    guard bits.golomb() != nil, Self.skipPictureOrder(&bits), bits.golomb() != nil,
      bits.read(1) != nil, let columns = bits.golomb(), let rows = bits.golomb(),
      let framesOnly = bits.read(1)
    else { return nil }
    codedWidth = (columns + 1) * 16
    codedHeight = (rows + 1) * 16 * (2 - framesOnly)
  }

  private static func skipHighProfile(_ bits: inout BitReader) -> Bool {
    guard let chroma = bits.golomb() else { return false }
    if chroma == 3, bits.read(1) == nil { return false }
    guard bits.golomb() != nil, bits.golomb() != nil, bits.read(1) != nil,
      let scaling = bits.read(1)
    else { return false }
    guard scaling == 1 else { return true }
    for list in 0..<(chroma == 3 ? 12 : 8) {
      guard let present = bits.read(1) else { return false }
      if present == 1, !skipScalingList(&bits, size: list < 6 ? 16 : 64) { return false }
    }
    return true
  }

  private static func skipScalingList(_ bits: inout BitReader, size: Int) -> Bool {
    var last = 8
    for _ in 0..<size {
      guard let delta = bits.signedGolomb() else { return false }
      last = (last + delta) & 255
      // A zero ends the list: the rest repeats the last scale.
      if last == 0 { return true }
    }
    return true
  }

  private static func skipPictureOrder(_ bits: inout BitReader) -> Bool {
    guard let type = bits.golomb() else { return false }
    if type == 0 { return bits.golomb() != nil }
    guard type == 1 else { return type == 2 }
    guard bits.read(1) != nil, bits.golomb() != nil, bits.golomb() != nil,
      let cycle = bits.golomb(), cycle <= 255
    else { return false }
    for _ in 0..<cycle where bits.golomb() == nil { return false }
    return true
  }
}

/// Reads the bits behind a NAL unit's one-byte header, without the emulation prevention bytes.
private struct BitReader {
  private let bytes: UnsafeRawBufferPointer
  private var at = 1
  private var bit = 0
  private var zeros = 0

  init(_ bytes: UnsafeRawBufferPointer) { self.bytes = bytes }

  mutating func read(_ count: Int) -> Int? {
    var value = 0
    for _ in 0..<count {
      if bit == 0, zeros >= 2, at < bytes.count, bytes[at] == 3 {
        at += 1
        zeros = 0
      }
      guard at < bytes.count else { return nil }
      value = value << 1 | Int(bytes[at] >> (7 - bit) & 1)
      bit += 1
      if bit == 8 {
        zeros = bytes[at] == 0 ? zeros + 1 : 0
        bit = 0
        at += 1
      }
    }
    return value
  }

  mutating func golomb() -> Int? {
    var zeros = 0
    while true {
      guard let next = read(1) else { return nil }
      if next == 1 { break }
      zeros += 1
      if zeros > 31 { return nil }
    }
    return read(zeros).map { (1 << zeros) - 1 + $0 }
  }

  mutating func signedGolomb() -> Int? {
    golomb().map { $0 & 1 == 1 ? ($0 + 1) / 2 : -($0 / 2) }
  }
}
