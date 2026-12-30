import CoreMedia
import Foundation
import VideoToolbox

struct DecoderError: Error {
  let message: String
  let code: Int
}

/// One `VTDecompressionSession`, bound to one pair of parameter sets.
@available(iOS 17.4, macOS 14.4, *)
final class H264Decoder {
  struct Output {
    let status: OSStatus
    /// Nil when the decoder dropped the frame.
    let picture: CVPixelBuffer?
  }

  let sps: Data
  let pps: Data
  private let format: CMVideoFormatDescription
  private let session: VTDecompressionSession

  init(sps: Data, pps: Data) throws {
    guard let size = sps.withUnsafeBytes({ SequenceParameterSet($0) }) else {
      throw DecoderError(message: "The video has an unreadable SPS", code: 0)
    }
    guard size.sizeAccepted else {
      throw DecoderError(
        message: "The video is \(size.codedWidth)×\(size.codedHeight), outside 2 to 8192", code: 0)
    }
    self.sps = sps
    self.pps = pps
    format = try Self.makeFormat(sps: sps, pps: pps)
    var created: VTDecompressionSession?
    let attributes: [CFString: Any] = [
      kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
      kCVPixelBufferIOSurfacePropertiesKey: [CFString: Any](),
    ]
    try check(
      VTDecompressionSessionCreate(
        allocator: nil, formatDescription: format, decoderSpecification: nil,
        imageBufferAttributes: attributes as CFDictionary, decompressionSessionOut: &created),
      "Creating the decoder")
    guard let created else { throw DecoderError(message: "No decoder was created", code: 0) }
    session = created
    // A hint: a decoder without it still decodes.
    VTSessionSetProperty(
      session, key: kVTDecompressionPropertyKey_RealTime, value: kCFBooleanTrue)
  }

  deinit { VTDecompressionSessionInvalidate(session) }

  /// `done` runs once for each accepted frame, in decode order, on VideoToolbox's thread.
  func decode(
    _ unit: AccessUnit, in payload: UnsafeRawBufferPointer, keyFrame: Bool,
    done: @escaping (Output) -> Void
  ) throws {
    let sample = try makeSample(unit, in: payload, keyFrame: keyFrame)
    try check(
      VTDecompressionSessionDecodeFrame(
        session, sampleBuffer: sample, flags: [._EnableAsynchronousDecompression],
        infoFlagsOut: nil
      ) { status, _, picture, _, _ in done(Output(status: status, picture: picture)) },
      "Decoding a frame")
  }

  private static func makeFormat(sps: Data, pps: Data) throws -> CMVideoFormatDescription {
    var format: CMVideoFormatDescription?
    let status = sps.withUnsafeBytes { spsBytes in
      pps.withUnsafeBytes { ppsBytes in
        let sets = [spsBytes, ppsBytes].map { $0.bindMemory(to: UInt8.self) }
        return CMVideoFormatDescriptionCreateFromH264ParameterSets(
          allocator: nil, parameterSetCount: 2,
          parameterSetPointers: sets.compactMap(\.baseAddress),
          parameterSetSizes: sets.map(\.count), nalUnitHeaderLength: 4,
          formatDescriptionOut: &format)
      }
    }
    try check(status, "Reading the parameter sets")
    guard let format else { throw DecoderError(message: "No video format", code: 0) }
    return format
  }

  /// The one payload copy: Annex B in, length-prefixed units in a block buffer out.
  private func makeSample(
    _ unit: AccessUnit, in payload: UnsafeRawBufferPointer, keyFrame: Bool
  ) throws -> CMSampleBuffer {
    let size = unit.lengthPrefixedBytes
    var block: CMBlockBuffer?
    try check(
      CMBlockBufferCreateWithMemoryBlock(
        allocator: nil, memoryBlock: nil, blockLength: size, blockAllocator: nil,
        customBlockSource: nil, offsetToData: 0, dataLength: size,
        flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block),
      "Allocating a frame")
    var start: UnsafeMutablePointer<CChar>?
    guard let block else { throw DecoderError(message: "No memory for a frame", code: 0) }
    try check(
      CMBlockBufferGetDataPointer(
        block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: nil, dataPointerOut: &start),
      "Filling a frame")
    unit.writeLengthPrefixed(payload, to: UnsafeMutableRawBufferPointer(start: start, count: size))
    var sample: CMSampleBuffer?
    var sampleSize = size
    try check(
      CMSampleBufferCreateReady(
        allocator: nil, dataBuffer: block, formatDescription: format, sampleCount: 1,
        sampleTimingEntryCount: 0, sampleTimingArray: nil, sampleSizeEntryCount: 1,
        sampleSizeArray: &sampleSize, sampleBufferOut: &sample),
      "Wrapping a frame")
    guard let sample else { throw DecoderError(message: "No frame sample", code: 0) }
    if !keyFrame { sample.setAttachment(kCMSampleAttachmentKey_NotSync) }
    return sample
  }
}

extension CMSampleBuffer {
  func setAttachment(_ key: CFString) {
    guard
      let all = CMSampleBufferGetSampleAttachmentsArray(self, createIfNecessary: true)
        as? [CFMutableDictionary], let first = all.first
    else { return }
    CFDictionarySetValue(
      first, Unmanaged.passUnretained(key).toOpaque(),
      Unmanaged.passUnretained(kCFBooleanTrue).toOpaque())
  }
}

func check(_ status: OSStatus, _ action: String) throws {
  guard status == noErr else {
    throw DecoderError(message: "\(action) failed (\(status))", code: Int(status))
  }
}
