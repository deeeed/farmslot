import Foundation

/// The gateway's `0xDE` envelope: `StreamFrameV2` in `packages/protocol/src/transport/stream-frame-v2.ts`.
/// The golden vectors in `test-vectors/` hold this parser to that codec.
struct StreamFrame {
  struct Truncated: Error, Equatable {}

  static let magic: UInt8 = 0xDE
  static let headerBytes = 24

  let keyFrame: Bool
  let discontinuity: Bool
  let geometryTrusted: Bool
  let catchUp: Bool
  let focusTier: Bool
  let resourceIndex: Int
  let captureGen: Int
  let geomGen: Int
  let seq: Int
  /// The sender's hint. The decoder's cropped output is authoritative.
  let width: Int
  let height: Int
  let capturePtsUs: UInt64
  /// One Annex B access unit; shares the message's storage.
  let payload: Data
  /// What `payload` keeps in memory: the message can carry more than the frame.
  let messageBytes: Int

  /// Nil for a message that is not `0xDE`, which is ignored. Throws when bytes are missing.
  static func parse(_ message: Data) throws -> StreamFrame? {
    guard message.first == magic else { return nil }
    guard message.count >= headerBytes else { throw Truncated() }
    return try message.withUnsafeBytes { raw in
      let flags = raw[1]
      let u16 = { (at: Int) in Int(raw[at]) << 8 | Int(raw[at + 1]) }
      let payloadBytes = u16(20) << 16 | u16(22)
      guard payloadBytes <= message.count - headerBytes else { throw Truncated() }
      let start = message.startIndex + headerBytes
      return StreamFrame(
        keyFrame: flags & 1 != 0,
        discontinuity: flags & 1 << 1 != 0,
        geometryTrusted: flags & 1 << 2 != 0,
        catchUp: flags & 1 << 6 != 0,
        focusTier: flags & 1 << 7 != 0,
        resourceIndex: Int(flags >> 3 & 7),
        captureGen: u16(2),
        geomGen: u16(4),
        seq: u16(6),
        width: u16(8),
        height: u16(10),
        capturePtsUs: (12..<20).reduce(0) { $0 << 8 | UInt64(raw[$1]) },
        payload: message[start..<start + payloadBytes], messageBytes: message.count)
    }
  }
}
