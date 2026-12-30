import CoreMedia
import VideoToolbox
import XCTest

@testable import FarmslotDeviceVideoCore

/// Encodes a moving picture as capture-helper does: real time, no reordering, Annex B.
final class Clip {
  struct Header {
    var captureGen: UInt16 = 1
    var geomGen: UInt16 = 1
    var trusted = true
    var catchUp = false
    var resource: UInt8 = 2
  }

  let width, height: Int
  private var session: VTCompressionSession!
  private var count = 0

  init(width: Int, height: Int) throws {
    (self.width, self.height) = (width, height)
    try check(
      VTCompressionSessionCreate(
        allocator: nil, width: Int32(width), height: Int32(height),
        codecType: kCMVideoCodecType_H264, encoderSpecification: nil, imageBufferAttributes: nil,
        compressedDataAllocator: nil, outputCallback: nil, refcon: nil,
        compressionSessionOut: &session), "encoder")
    for (key, value) in [
      (kVTCompressionPropertyKey_RealTime, kCFBooleanTrue as CFTypeRef),
      (kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse),
      (kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_Main_AutoLevel),
      (kVTCompressionPropertyKey_AverageBitRate, 3_000_000 as CFNumber),
    ] { VTSessionSetProperty(session, key: key, value: value) }
  }

  deinit { VTCompressionSessionInvalidate(session) }

  func message(key: Bool = false, _ header: Header = Header()) throws -> Data {
    count += 1
    var made: CVPixelBuffer?
    CVPixelBufferCreate(
      nil, width, height, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
      [kCVPixelBufferIOSurfacePropertiesKey: [CFString: Any]()] as CFDictionary, &made)
    let buffer = try XCTUnwrap(made)
    CVPixelBufferLockBaseAddress(buffer, [])
    for plane in 0..<2 {
      let base = CVPixelBufferGetBaseAddressOfPlane(buffer, plane)!
      let stride = CVPixelBufferGetBytesPerRowOfPlane(buffer, plane)
      for row in 0..<CVPixelBufferGetHeightOfPlane(buffer, plane) {
        memset(base + row * stride, Int32(plane == 0 ? 40 + (row + count * 4) % 160 : 128), stride)
      }
    }
    CVPixelBufferUnlockBaseAddress(buffer, [])
    var sample: CMSampleBuffer?
    try check(
      VTCompressionSessionEncodeFrame(
        session, imageBuffer: buffer,
        presentationTimeStamp: CMTime(value: CMTimeValue(count), timescale: 60), duration: .invalid,
        frameProperties: [kVTEncodeFrameOptionKey_ForceKeyFrame: key] as CFDictionary,
        infoFlagsOut: nil) { _, _, output in sample = output }, "encode")
    VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid)
    return Self.envelope(
      try annexB(XCTUnwrap(sample), key: key), key: key, header, size: (width, height), seq: count)
  }

  private func annexB(_ sample: CMSampleBuffer, key: Bool) throws -> Data {
    var out = Data()
    if key, let format = CMSampleBufferGetFormatDescription(sample) {
      for index in 0..<2 {
        var set: UnsafePointer<UInt8>?
        var size = 0
        CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
          format, parameterSetIndex: index, parameterSetPointerOut: &set,
          parameterSetSizeOut: &size, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil)
        out += [0, 0, 0, 1] + Data(bytes: set!, count: size)
      }
    }
    let avcc = try XCTUnwrap(CMSampleBufferGetDataBuffer(sample)).dataBytes()
    var at = 0
    while at + 4 <= avcc.count {
      let size = avcc[at..<at + 4].reduce(0) { $0 << 8 | Int($1) }
      out += [0, 0, 0, 1] + avcc[at + 4..<at + 4 + size]
      at += 4 + size
    }
    return out
  }

  static func envelope(
    _ payload: Data, key: Bool, _ header: Header, size: (Int, Int), seq: Int
  ) -> Data {
    var out = Data([
      0xDE,
      (key ? 1 : 0) | (header.trusted ? 4 : 0) | header.resource << 3 | (header.catchUp ? 64 : 0),
    ])
    func append(_ value: some FixedWidthInteger) {
      withUnsafeBytes(of: value.bigEndian) { out.append(contentsOf: $0) }
    }
    append(header.captureGen)
    append(header.geomGen)
    append(UInt16(truncatingIfNeeded: seq))
    append(UInt16(size.0))
    append(UInt16(size.1))
    append(UInt64(now() * 1_000_000))
    append(UInt32(payload.count))
    return out + payload
  }
}
