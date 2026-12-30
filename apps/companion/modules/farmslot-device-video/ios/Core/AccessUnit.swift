import Foundation

/// The NAL units of one Annex B payload, as ranges into it.
struct AccessUnit {
  /// The last ones in the payload. They configure the decoder and are not decoded in band.
  private(set) var sps: Range<Int>?
  private(set) var pps: Range<Int>?
  /// Every other unit, in order.
  private(set) var units: [Range<Int>] = []

  /// Units follow `00 00 01`. Trailing zeros belong to the next start code or to padding.
  init(_ bytes: UnsafeRawBufferPointer) {
    var start: Int?
    var at = 0
    while at + 2 < bytes.count {
      if bytes[at + 2] > 1 {
        at += 3
      } else if bytes[at] == 0, bytes[at + 1] == 0, bytes[at + 2] == 1 {
        if let start { add(start, at, bytes) }
        start = at + 3
        at += 3
      } else {
        at += 1
      }
    }
    if let start { add(start, bytes.count, bytes) }
  }

  /// Size of `writeLengthPrefixed`'s output.
  var lengthPrefixedBytes: Int { units.reduce(0) { $0 + 4 + $1.count } }

  /// AVCC: each unit behind its four-byte big-endian length.
  func writeLengthPrefixed(_ bytes: UnsafeRawBufferPointer, to out: UnsafeMutableRawBufferPointer) {
    var at = 0
    for unit in units {
      out.storeBytes(of: UInt32(unit.count).bigEndian, toByteOffset: at, as: UInt32.self)
      UnsafeMutableRawBufferPointer(rebasing: out[(at + 4)...]).copyMemory(
        from: UnsafeRawBufferPointer(rebasing: bytes[unit]))
      at += 4 + unit.count
    }
  }

  private mutating func add(_ start: Int, _ limit: Int, _ bytes: UnsafeRawBufferPointer) {
    var end = limit
    while end > start, bytes[end - 1] == 0 { end -= 1 }
    guard end > start else { return }
    switch bytes[start] & 31 {
    case 7: sps = start..<end
    case 8: pps = start..<end
    default: units.append(start..<end)
    }
  }
}
