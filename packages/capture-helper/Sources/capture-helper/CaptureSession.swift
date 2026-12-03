import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit
import VideoToolbox

final class WindowSlot: @unchecked Sendable {
    let index: UInt8
    let name: String
    let stream: SCStream?
    let delegate: CaptureDelegate
    let errorDelegate: WindowErrorDelegate
    let outWidth: Int
    let outHeight: Int
    private let stopLock = NSLock()
    private var simulatedTimer: DispatchSourceTimer?
    private var stopped = false

    init(
        index: UInt8,
        name: String,
        stream: SCStream?,
        delegate: CaptureDelegate,
        errorDelegate: WindowErrorDelegate,
        outWidth: Int,
        outHeight: Int
    ) {
        self.index = index
        self.name = name
        self.stream = stream
        self.delegate = delegate
        self.errorDelegate = errorDelegate
        self.outWidth = outWidth
        self.outHeight = outHeight
    }

    func attachSimulatedTimer(_ timer: DispatchSourceTimer) {
        stopLock.lock()
        if stopped {
            stopLock.unlock()
            timer.cancel()
            return
        }
        simulatedTimer = timer
        stopLock.unlock()
    }

    func stop() {
        stopLock.lock()
        if stopped {
            stopLock.unlock()
            return
        }
        stopped = true
        let timer = simulatedTimer
        simulatedTimer = nil
        stopLock.unlock()

        timer?.cancel()
        delegate.stopAndInvalidate()
        stream?.stopCapture { _ in }
    }
}

final class CaptureController: @unchecked Sendable {
    let config: Config
    let session: SessionIO
    private let id = UUID().uuidString.prefix(8)
    private let lock = NSLock()
    private var slots: [WindowSlot?] = []
    private var closed = false
    private var onNonFramedInterrupt: ((Int32) -> Void)?

    init(config: Config, session: SessionIO, onNonFramedInterrupt: ((Int32) -> Void)? = nil) {
        self.config = config
        self.session = session
        self.onNonFramedInterrupt = onNonFramedInterrupt
    }

    func setNonFramedInterruptHandler(_ handler: @escaping (Int32) -> Void) {
        lock.withLock { onNonFramedInterrupt = handler }
    }

    var activeWindowCount: Int {
        lock.withLock { slots.compactMap { $0 }.count }
    }

    func hasSlot(at index: Int) -> Bool {
        lock.withLock { index >= 0 && index < slots.count && slots[index] != nil }
    }

    private func reserveIndex() throws -> UInt8 {
        try lock.withLock {
            if closed {
                throw CaptureError.setupFailed("capture session is already closed")
            }
            if let freeIndex = slots.firstIndex(where: { $0 == nil }) {
                return UInt8(freeIndex)
            }
            guard slots.count < 256 else {
                throw CaptureError.setupFailed("maximum of 256 concurrent windows reached")
            }
            let index = slots.count
            slots.append(nil)
            return UInt8(index)
        }
    }

    func addWindowCapture(name: String, window: SCWindow) async throws -> WindowSlot {
        try CaptureLimits.validate(config)
        let index = try reserveIndex()

        let srcW = max(2, Int(window.frame.width))
        let srcH = max(2, Int(window.frame.height))
        let scale = min(Double(config.maxSize) / Double(max(srcW, srcH)), 1.0)
        let outW = max(2, Int(Double(srcW) * scale) & ~1)
        let outH = max(2, Int(Double(srcH) * scale) & ~1)
        let vtSession = try makeCompressionSession(width: outW, height: outH, maxFps: config.maxFps)

        let filter = SCContentFilter(desktopIndependentWindow: window)
        let streamConfig = SCStreamConfiguration()
        streamConfig.minimumFrameInterval = .zero
        streamConfig.width = outW
        streamConfig.height = outH
        streamConfig.pixelFormat = kCVPixelFormatType_32BGRA
        streamConfig.showsCursor = false
        streamConfig.queueDepth = 3

        let errorDelegate = WindowErrorDelegate(windowIndex: index, controller: self)
        let stream = SCStream(filter: filter, configuration: streamConfig, delegate: errorDelegate)

        let delegate = CaptureDelegate(
            vtSession: vtSession,
            maxFps: config.maxFps,
            windowIndex: index,
            framed: config.framed,
            session: session
        )
        do {
            try stream.addStreamOutput(
                delegate,
                type: .screen,
                sampleHandlerQueue: DispatchQueue(label: "capture-\(id)-\(index)")
            )
            try await stream.startCapture()
        } catch {
            delegate.stopAndInvalidate()
            throw error
        }

        let slot = WindowSlot(
            index: index,
            name: name,
            stream: stream,
            delegate: delegate,
            errorDelegate: errorDelegate,
            outWidth: outW,
            outHeight: outH
        )
        errorDelegate.slot = slot

        let shouldStop = lock.withLock { () -> Bool in
            if closed { return true }
            slots[Int(index)] = slot
            return false
        }
        if shouldStop {
            slot.stop()
            throw CaptureError.setupFailed("capture session closed during setup")
        }
        return slot
    }

    /// Test hook counterpart of addWindowCapture: synthetic frames, then a simulated stream interruption.
    func addSimulatedWindowCapture(frames: Int) throws -> WindowSlot {
        try CaptureLimits.validate(config)
        let index = try reserveIndex()
        let vtSession = try makeCompressionSession(
            width: simulatedFrameWidth,
            height: simulatedFrameHeight,
            maxFps: config.maxFps
        )
        let errorDelegate = WindowErrorDelegate(windowIndex: index, controller: self)
        let delegate = CaptureDelegate(
            vtSession: vtSession,
            maxFps: config.maxFps,
            windowIndex: index,
            framed: config.framed,
            session: session
        )
        let slot = WindowSlot(
            index: index,
            name: "simulated",
            stream: nil,
            delegate: delegate,
            errorDelegate: errorDelegate,
            outWidth: simulatedFrameWidth,
            outHeight: simulatedFrameHeight
        )
        errorDelegate.slot = slot

        let shouldStop = lock.withLock { () -> Bool in
            if closed { return true }
            slots[Int(index)] = slot
            return false
        }
        if shouldStop {
            slot.stop()
            throw CaptureError.setupFailed("capture session closed during setup")
        }

        let timer = runSimulatedInterruptedStream(
            frames: frames,
            fps: config.maxFps,
            queue: DispatchQueue(label: "capture-\(id)-\(index)"),
            onFrame: delegate.encode,
            onStop: errorDelegate.streamDidStop
        )
        slot.attachSimulatedTimer(timer)
        return slot
    }

    @discardableResult
    func removeWindowCapture(index: Int) -> Bool {
        let removed: WindowSlot? = lock.withLock {
            guard index >= 0, index < slots.count, let slot = slots[index] else { return nil }
            slots[index] = nil
            return slot
        }
        guard let removed else { return false }
        removed.stop()
        return true
    }

    func removeAllWindows() {
        let toStop: [WindowSlot] = lock.withLock {
            closed = true
            var active: [WindowSlot] = []
            for index in 0..<slots.count {
                if let slot = slots[index] {
                    active.append(slot)
                    slots[index] = nil
                }
            }
            return active
        }
        for slot in toStop {
            slot.stop()
        }
    }

    fileprivate func handleStreamDidStop(slot: WindowSlot?, windowIndex: UInt8, error: Error) {
        let index = Int(windowIndex)
        let detached: (slot: WindowSlot, remaining: Int, handler: ((Int32) -> Void)?)? = lock.withLock {
            guard !closed, index >= 0, index < slots.count, let current = slots[index] else { return nil }
            if let slot, current !== slot { return nil }
            slots[index] = nil
            let remaining = slots.compactMap { $0 }.count
            return (current, remaining, onNonFramedInterrupt)
        }
        guard let detached else { return }

        session.logErrorMessage(
            code: "stream_stopped",
            message: "window[\(windowIndex)] stream stopped: \(error)",
            context: ["windowIndex": index]
        )
        let stats = detached.slot.delegate.encodedStats()
        // Flush frames already handed to the encoder before reporting what was kept.
        detached.slot.stop()
        session.logStreamInterrupted(
            frames: stats.frames,
            mediaTimeMs: stats.mediaTimeMs,
            cause: error,
            context: ["index": index]
        )
        session.logEvent(("type", "removed"), ("index", index))
        // A framed session keeps running so its controller can add windows; a plain capture has nothing left to stream.
        if !config.framed && detached.remaining == 0 {
            detached.handler?(streamInterruptedExitCode)
        }
    }
}

private func makeCompressionSession(width outW: Int, height outH: Int, maxFps: Int32) throws -> VTCompressionSession {
    var session: VTCompressionSession?
    let status = VTCompressionSessionCreate(
        allocator: nil,
        width: Int32(outW), height: Int32(outH),
        codecType: kCMVideoCodecType_H264,
        encoderSpecification: nil,
        imageBufferAttributes: nil,
        compressedDataAllocator: nil,
        outputCallback: nil,
        refcon: nil,
        compressionSessionOut: &session
    )
    guard status == noErr, let session else {
        throw CaptureError.setupFailed("VTCompressionSessionCreate failed: \(status)")
    }

    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Baseline_AutoLevel)
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: 500_000 as CFNumber)
    let keyFrameInterval = max(Int64(1), Int64(maxFps) * 2)
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: keyFrameInterval as CFNumber)
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
    VTCompressionSessionPrepareToEncodeFrames(session)
    return session
}

final class WindowErrorDelegate: NSObject, SCStreamDelegate, @unchecked Sendable {
    let windowIndex: UInt8
    weak var controller: CaptureController?
    weak var slot: WindowSlot?

    init(windowIndex: UInt8, controller: CaptureController) {
        self.windowIndex = windowIndex
        self.controller = controller
        super.init()
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        streamDidStop(with: error)
    }

    func streamDidStop(with error: Error) {
        controller?.handleStreamDidStop(slot: slot, windowIndex: windowIndex, error: error)
    }
}

final class CaptureDelegate: NSObject, SCStreamOutput, @unchecked Sendable {
    let vtSession: VTCompressionSession
    let maxFps: Int32
    let windowIndex: UInt8
    let framed: Bool
    let session: SessionIO

    private var frameCount: Int64 = 0
    private let keyFrameInterval: Int64
    private let minEncodeInterval: CMTime
    private var lastEncodedPts: CMTime = .invalid
    private var firstEncodedPts: CMTime = .invalid
    private let encodeLock = NSLock()
    private var stopped = false

    init(
        vtSession: VTCompressionSession,
        maxFps: Int32,
        windowIndex: UInt8,
        framed: Bool,
        session: SessionIO
    ) {
        self.vtSession = vtSession
        self.maxFps = maxFps
        self.windowIndex = windowIndex
        self.framed = framed
        self.session = session
        self.keyFrameInterval = max(Int64(1), Int64(maxFps) * 2)
        self.minEncodeInterval = CMTime(value: 1, timescale: max(1, maxFps))
        super.init()
    }

    func encodedStats() -> (frames: Int, mediaTimeMs: Double) {
        encodeLock.withLock {
            let media = lastEncodedPts.isValid ? CMTimeGetSeconds(CMTimeSubtract(lastEncodedPts, firstEncodedPts)) * 1000 : 0
            return (Int(frameCount), media)
        }
    }

    func stopAndInvalidate() {
        encodeLock.lock()
        if stopped {
            encodeLock.unlock()
            return
        }
        stopped = true
        encodeLock.unlock()

        VTCompressionSessionCompleteFrames(vtSession, untilPresentationTimeStamp: .invalid)
        VTCompressionSessionInvalidate(vtSession)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen else { return }
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        encode(pixelBuffer, pts: CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
    }

    func encode(_ pixelBuffer: CVPixelBuffer, pts: CMTime) {
        encodeLock.lock()
        if stopped {
            encodeLock.unlock()
            return
        }
        if lastEncodedPts.isValid {
            let delta = CMTimeSubtract(pts, lastEncodedPts)
            if delta.isNumeric && CMTimeCompare(delta, minEncodeInterval) < 0 {
                encodeLock.unlock()
                return
            }
        }
        let duration = CMTime(value: 1, timescale: maxFps)
        let currentCount = frameCount
        var properties: CFDictionary? = nil
        if currentCount % keyFrameInterval == 0 {
            properties = [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary
        }

        VTCompressionSessionEncodeFrame(
            vtSession,
            imageBuffer: pixelBuffer,
            presentationTimeStamp: pts,
            duration: duration,
            frameProperties: properties,
            infoFlagsOut: nil,
            outputHandler: { [self] status, _, sampleBuffer in
                guard status == noErr, let sampleBuffer else { return }
                self.handleEncodedFrame(sampleBuffer)
            }
        )
        if !firstEncodedPts.isValid { firstEncodedPts = pts }
        lastEncodedPts = pts
        frameCount += 1
        let updatedCount = frameCount
        encodeLock.unlock()

        if updatedCount == 1 || updatedCount % 300 == 0 {
            session.log("info", "window=\(windowIndex) frames=\(updatedCount)")
        }
    }

    private func handleEncodedFrame(_ sampleBuffer: CMSampleBuffer) {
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

        let frameData = Data(bytes: pointer, count: totalLength)
        output.append(lengthPrefixedToAnnexB(frameData))

        if framed {
            var header = Data(count: 6)
            let length = UInt32(output.count)
            header[0] = UInt8((length >> 24) & 0xFF)
            header[1] = UInt8((length >> 16) & 0xFF)
            header[2] = UInt8((length >> 8) & 0xFF)
            header[3] = UInt8(length & 0xFF)
            header[4] = isKeyframe ? 1 : 0
            header[5] = windowIndex
            session.writeStdout(header + output)
        } else {
            session.writeStdout(output)
        }
    }
}
