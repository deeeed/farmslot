import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit
import VideoToolbox

/// Encoder + geometry state a slot can swap atomically (reconfigure / geometry change).
struct SlotEncoderState {
    var settings: EncoderSettings
    var info: EncoderInfo
    var geometry: SlotGeometry
    var geomGen: UInt16
}

/// Metadata frozen when a frame is submitted, so late encoder callbacks keep their own generations.
private struct FrameContext {
    let captureGen: UInt16
    let geomGen: UInt16
    let geometryTrusted: Bool
    let ptsUs: UInt64
    let discontinuity: Bool
    let submittedAtNs: UInt64
    let cropMs: Double?
}

final class CaptureDelegate: NSObject, SCStreamOutput, @unchecked Sendable {
    let windowIndex: UInt8
    let framed: Bool
    let protocolVersion: Int
    let captureGen: UInt16
    let session: SessionIO
    let sampleQueue: DispatchQueue

    /// Guards the VT session, encoder/geometry state, the retained buffer and PTS bookkeeping.
    private let encodeLock = NSLock()
    private var vtSession: VTCompressionSession
    private var state: SlotEncoderState
    private let cropper = FrameCropper()
    private var latestBuffer: CVPixelBuffer?
    private var lastSubmittedPts: CMTime = .invalid
    private var firstSubmittedPts: CMTime = .invalid
    private var frameCount: Int64 = 0
    private var stopped = false
    private var loggedCropFailure = false

    /// Guards flags touched from encoder callbacks (never nested inside callbacks with encodeLock).
    private let flagsLock = NSLock()
    private var forceKeyframe = false
    private var pendingDiscontinuity = false
    private var submitCounter: UInt64 = 0
    private var stats: StreamStatsAccumulator

    init(
        vtSession: VTCompressionSession,
        state: SlotEncoderState,
        windowIndex: UInt8,
        framed: Bool,
        protocolVersion: Int,
        captureGen: UInt16,
        session: SessionIO,
        sampleQueue: DispatchQueue
    ) {
        self.vtSession = vtSession
        self.state = state
        self.windowIndex = windowIndex
        self.framed = framed
        self.protocolVersion = protocolVersion
        self.captureGen = captureGen
        self.session = session
        self.sampleQueue = sampleQueue
        self.stats = StreamStatsAccumulator(windowIndex: windowIndex)
        super.init()
    }

    var currentState: SlotEncoderState {
        encodeLock.withLock { state }
    }

    func encodedStats() -> (frames: Int, mediaTimeMs: Double) {
        encodeLock.withLock {
            let media = lastSubmittedPts.isValid ? CMTimeGetSeconds(CMTimeSubtract(lastSubmittedPts, firstSubmittedPts)) * 1000 : 0
            return (Int(frameCount), media)
        }
    }

    func stopAndInvalidate() {
        let session: VTCompressionSession? = encodeLock.withLock {
            if stopped { return nil }
            stopped = true
            latestBuffer = nil
            return vtSession
        }
        guard let session else { return }
        VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid)
        VTCompressionSessionInvalidate(session)
    }

    /// Swaps in a new encoder session and/or geometry; the next frame is forced to an IDR.
    /// Returns the resulting state (geomGen bumped when output size or crop changed).
    @discardableResult
    func apply(settings: EncoderSettings, info: EncoderInfo, geometry: SlotGeometry, newSession: VTCompressionSession?) -> SlotEncoderState {
        let (oldSession, result): (VTCompressionSession?, SlotEncoderState) = encodeLock.withLock {
            var next = state
            if geometry != state.geometry {
                next.geomGen &+= 1
            }
            next.settings = settings
            next.info = info
            next.geometry = geometry
            state = next
            guard let newSession else { return (nil, next) }
            if stopped {
                return (newSession, next)
            }
            let old = vtSession
            vtSession = newSession
            return (old, next)
        }
        flagsLock.withLock { forceKeyframe = true }
        if let oldSession {
            // Output callbacks never take encodeLock, so flushing outside it cannot deadlock.
            VTCompressionSessionCompleteFrames(oldSession, untilPresentationTimeStamp: .invalid)
            VTCompressionSessionInvalidate(oldSession)
        }
        return result
    }

    /// Forces the next frame to be an IDR. If no new frame is submitted shortly (static screen),
    /// re-encodes the retained latest buffer as a keyframe.
    func requestKeyframe() {
        let counter = flagsLock.withLock { () -> UInt64 in
            forceKeyframe = true
            return submitCounter
        }
        sampleQueue.asyncAfter(deadline: .now() + .milliseconds(12)) { [weak self] in
            self?.reencodeLatestIfIdle(since: counter)
        }
    }

    private func reencodeLatestIfIdle(since counter: UInt64) {
        encodeLock.lock()
        defer { encodeLock.unlock() }
        guard !stopped, let buffer = latestBuffer else { return }
        let stillPending = flagsLock.withLock { forceKeyframe && submitCounter == counter }
        guard stillPending else { return }
        submitLocked(buffer, pts: CMClockGetTime(CMClockGetHostTimeClock()), cropMs: nil)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen else { return }
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let status = attachments.first?[.status] as? Int,
              status == SCFrameStatus.complete.rawValue else { return }
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        encode(pixelBuffer, pts: CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
    }

    func encode(_ pixelBuffer: CVPixelBuffer, pts: CMTime) {
        encodeLock.lock()
        if stopped {
            encodeLock.unlock()
            return
        }
        var frame = pixelBuffer
        var cropMs: Double? = nil
        if let plan = state.geometry.crop {
            let start = DispatchTime.now().uptimeNanoseconds
            do {
                frame = try cropper.crop(pixelBuffer, plan: plan)
            } catch {
                let shouldLog = !loggedCropFailure
                loggedCropFailure = true
                encodeLock.unlock()
                flagsLock.withLock { pendingDiscontinuity = true }
                if shouldLog {
                    session.logErrorMessage(code: "crop_failed", message: "window[\(windowIndex)] crop failed: \(error)", context: ["index": Int(windowIndex)])
                }
                return
            }
            cropMs = Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000
        }
        latestBuffer = frame
        submitLocked(frame, pts: pts, cropMs: cropMs)
        let count = frameCount
        encodeLock.unlock()

        if count == 1 || count % 300 == 0 {
            session.log("info", "window=\(windowIndex) frames=\(count)")
        }
    }

    /// Caller holds encodeLock.
    private func submitLocked(_ buffer: CVPixelBuffer, pts sourcePts: CMTime, cropMs: Double?) {
        var pts = sourcePts
        if lastSubmittedPts.isValid, CMTimeCompare(pts, lastSubmittedPts) <= 0 {
            pts = CMTimeAdd(lastSubmittedPts, CMTime(value: 1, timescale: 1_000_000))
        }
        let (force, discontinuity) = flagsLock.withLock { () -> (Bool, Bool) in
            let flags = (forceKeyframe, pendingDiscontinuity)
            forceKeyframe = false
            pendingDiscontinuity = false
            submitCounter &+= 1
            return flags
        }
        let context = FrameContext(
            captureGen: captureGen,
            geomGen: state.geomGen,
            geometryTrusted: state.geometry.trusted,
            ptsUs: microseconds(pts),
            discontinuity: discontinuity,
            submittedAtNs: DispatchTime.now().uptimeNanoseconds,
            cropMs: cropMs
        )
        let properties: CFDictionary? = force ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil
        let status = VTCompressionSessionEncodeFrame(
            vtSession,
            imageBuffer: buffer,
            presentationTimeStamp: pts,
            duration: CMTime(value: 1, timescale: max(1, state.settings.fps)),
            frameProperties: properties,
            infoFlagsOut: nil,
            outputHandler: { [weak self] status, flags, sampleBuffer in
                guard let self else { return }
                guard status == noErr, !flags.contains(.frameDropped), let sampleBuffer else {
                    self.noteHelperDrop()
                    return
                }
                self.handleEncodedFrame(sampleBuffer, context: context)
            }
        )
        guard status == noErr else {
            noteHelperDrop()
            return
        }
        if !firstSubmittedPts.isValid { firstSubmittedPts = pts }
        lastSubmittedPts = pts
        frameCount += 1
    }

    /// A frame was lost inside the helper: the next frame is an IDR flagged as a discontinuity.
    private func noteHelperDrop() {
        flagsLock.withLock {
            forceKeyframe = true
            pendingDiscontinuity = true
        }
    }

    private func handleEncodedFrame(_ sampleBuffer: CMSampleBuffer, context: FrameContext) {
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[CFString: Any]],
              let first = attachments.first else { return }

        let isKeyframe = !(first[kCMSampleAttachmentKey_NotSync] as? Bool ?? false)
        var output = Data()
        if isKeyframe, let format = CMSampleBufferGetFormatDescription(sampleBuffer) {
            output.append(extractParameterSets(from: format))
        }

        guard let dataBuffer = CMSampleBufferGetDataBuffer(sampleBuffer) else { return }
        var totalLength: Int = 0
        var dataPointer: UnsafeMutablePointer<Int8>?
        guard CMBlockBufferGetDataPointer(
            dataBuffer,
            atOffset: 0,
            lengthAtOffsetOut: nil,
            totalLengthOut: &totalLength,
            dataPointerOut: &dataPointer
        ) == noErr,
        let pointer = dataPointer else { return }
        output.append(lengthPrefixedToAnnexB(Data(bytes: pointer, count: totalLength)))

        guard framed else {
            session.writeStdout(output)
            return
        }
        let header: Data
        if protocolVersion == StreamProtocol.v2 {
            var flags: FrameFlags = []
            if isKeyframe { flags.insert(.keyframe) }
            if context.discontinuity { flags.insert(.discontinuity) }
            if context.geometryTrusted { flags.insert(.geometryTrusted) }
            header = FramedHeader.v2(
                payloadLength: output.count,
                flags: flags,
                windowIndex: windowIndex,
                captureGen: context.captureGen,
                geomGen: context.geomGen,
                capturePtsUs: context.ptsUs
            )
            let encodeMs = Double(DispatchTime.now().uptimeNanoseconds - context.submittedAtNs) / 1_000_000
            let nowSeconds = Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000_000
            if let event = flagsLock.withLock({ stats.record(cropMs: context.cropMs, encodeMs: encodeMs, now: nowSeconds) }) {
                session.emitJSONLine(event, toStderr: true)
            }
        } else {
            header = FramedHeader.v1(payloadLength: output.count, keyframe: isKeyframe, windowIndex: windowIndex)
        }
        session.writeVideoFrame(header + output, windowIndex: windowIndex, isKeyframe: isKeyframe)
    }
}

func microseconds(_ time: CMTime) -> UInt64 {
    guard time.isNumeric else { return 0 }
    let converted = CMTimeConvertScale(time, timescale: 1_000_000, method: .roundTowardNegativeInfinity)
    return converted.value > 0 ? UInt64(converted.value) : 0
}
