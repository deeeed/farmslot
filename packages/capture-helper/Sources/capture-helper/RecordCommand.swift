import AVFoundation
import Compression
import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit

enum ActiveRecordingPaths {
    private static let lock = NSLock()
    private static var reserved: Set<String> = []

    static func reserve(outputURL: URL) throws -> [String] {
        let keys = canonicalKeys(for: outputURL)
        return try lock.withLock {
            for key in keys where reserved.contains(key) {
                throw CaptureError.recordFailed("output path is already being recorded by another active session: \(outputURL.path)")
            }
            for key in keys {
                reserved.insert(key)
            }
            return keys
        }
    }

    static func release(_ keys: [String]) {
        lock.withLock {
            for key in keys {
                reserved.remove(key)
            }
        }
    }

    static func canonicalKeys(for outputURL: URL) -> [String] {
        let canonicalOut = canonicalPath(for: outputURL)
        let timingURL = URL(fileURLWithPath: outputURL.path + ".timing.json")
        let canonicalTiming = canonicalPath(for: timingURL)
        return canonicalOut == canonicalTiming ? [canonicalOut] : [canonicalOut, canonicalTiming]
    }

    static func canonicalPath(for url: URL) -> String {
        let standardized = url.standardizedFileURL
        let fileName = standardized.lastPathComponent
        let parentDir = standardized.deletingLastPathComponent()

        // Resolve symlinks only on the parent directory hierarchy so symlinks at the
        // final output/sidecar entry are reserved by their own directory entry name
        // rather than their target path.
        var missingDirComponents: [String] = []
        var current = parentDir
        let fm = FileManager.default
        while !fm.fileExists(atPath: current.path) {
            let next = current.deletingLastPathComponent()
            if next.path == current.path { break }
            missingDirComponents.append(current.lastPathComponent)
            current = next
        }

        let resolvedAncestor = current.resolvingSymlinksInPath()
        var resolved = resolvedAncestor
        for component in missingDirComponents.reversed() {
            resolved.appendPathComponent(component)
        }
        if !fileName.isEmpty && fileName != "/" {
            resolved.appendPathComponent(fileName)
        }

        let path = resolved.standardizedFileURL.path
        let values = try? resolvedAncestor.resourceValues(forKeys: [.volumeSupportsCaseSensitiveNamesKey])
        let isCaseSensitive = values?.volumeSupportsCaseSensitiveNames ?? true
        return isCaseSensitive ? path : path.lowercased()
    }
}

private func assertNotDirectory(
    atPath path: String,
    label: String,
    fm: FileManager,
    makeError: (String) -> CaptureError = { CaptureError.recordFailed($0) }
) throws {
    var isDir: ObjCBool = false
    guard fm.fileExists(atPath: path, isDirectory: &isDir) else { return }
    if isDir.boolValue {
        throw makeError("\(label) is a directory: \(path)")
    }
}

private func removeExistingRegularFile(
    atPath path: String,
    label: String,
    fm: FileManager,
    makeError: (String) -> CaptureError = { CaptureError.recordFailed($0) }
) throws {
    try assertNotDirectory(atPath: path, label: label, fm: fm, makeError: makeError)
    if fm.fileExists(atPath: path) {
        try fm.removeItem(atPath: path)
    }
}

func runRecord(_ config: Config, session: SessionIO) async throws -> Int32 {
    guard let outputPath = config.outputPath else {
        throw CaptureError.targetRequired("record requires --output PATH")
    }
    guard config.initialWindowId != nil || config.initialPid != nil || !config.initialNames.isEmpty else {
        throw CaptureError.targetRequired("record requires --window-id, --pid, or --window-name")
    }
    try CaptureLimits.validate(config)

    let outputURL = try session.authorizedOutputURL(for: outputPath)
    _ = try session.authorizedOutputURL(for: outputPath + ".timing.json")
    let fm = FileManager.default
    let priorTiming = outputURL.path + ".timing.json"
    try assertNotDirectory(atPath: outputURL.path, label: "output path", fm: fm)
    try assertNotDirectory(atPath: priorTiming, label: "timing sidecar path", fm: fm)

    // Before anything is created, removed or moved: a refused recording changes nothing.
    let simulatedFrames = simulatedInterruptFrameCount(environment: session.environment)
    let resolvedTarget = simulatedFrames == nil ? try await resolveTarget(config) : nil
    let targetWindow = resolvedTarget?.window.windowID ?? config.initialWindowId
    if let targetWindow { try ActiveRecordingTargets.reserve(targetWindow) }
    defer { if let targetWindow { ActiveRecordingTargets.release(targetWindow) } }
    let reservedPaths = try ActiveRecordingPaths.reserve(outputURL: outputURL)
    defer { ActiveRecordingPaths.release(reservedPaths) }

    if session.isCancelled {
        throw CaptureError.recordFailed("recording cancelled before capture started")
    }

    let outputDir = outputURL.deletingLastPathComponent().path
    if !fm.fileExists(atPath: outputDir) {
        try fm.createDirectory(atPath: outputDir, withIntermediateDirectories: true)
    }
    try removeExistingRegularFile(atPath: outputURL.path, label: "output path", fm: fm)
    try removeExistingRegularFile(atPath: priorTiming, label: "timing sidecar path", fm: fm)

    let source: RecordSource
    var start: [String: Any] = ["type": "record_start", "engine": "native", "output": outputPath]
    let outW: Int
    let outH: Int
    if let resolved = resolvedTarget {
        let window = try await prepareRecordingWindow(resolved)
        var inputs = recordGeometryInputs(for: window, cropMode: config.recordCropMode ?? .content)
        let geometry = try await settledRecordGeometry(
            &inputs,
            windowFrame: { currentWindowFrame(window.windowID) },
            lookup: { resolveSlotGeometry(inputs: $0, windowID: window.windowID, maxLongEdge: config.maxSize) }
        )
        outW = geometry.outputWidth
        outH = geometry.outputHeight
        source = .window(window, inputs, geometry)
        start["selector"] = resolved.selector
        start["windowId"] = Int(window.windowID)
        start["crop"] = geometry.crop == nil ? "window" : "content"
        start.merge(geometry.trustFields) { $1 }
        if let untrustedReason = geometry.untrustedReason {
            session.log("warn", "recording the whole window: \(untrustedReason)")
        }
    } else {
        source = .simulated(frames: simulatedFrames ?? 0)
        start["selector"] = "simulated"
        outW = simulatedFrameWidth
        outH = simulatedFrameHeight
    }

    if session.isCancelled {
        throw CaptureError.recordFailed("recording cancelled before capture started")
    }

    let profile = try await encodableRecordingProfile(
        outputURL: outputURL,
        width: outW,
        height: outH,
        maxFps: config.maxFps
    )
    let delegate = try NativeRecordDelegate(
        outputURL: outputURL,
        width: outW,
        height: outH,
        maxFps: config.maxFps,
        profile: profile,
        session: session
    )
    defer { delegate.clearStopHandler() }
    let queue = DispatchQueue(label: "record-writer-\(delegate.recordingId)")
    start["recording_id"] = delegate.recordingId
    start["width"] = outW
    start["height"] = outH

    let stop: () async throws -> Void
    var monitor: RecordGeometryMonitor?
    switch source {
    case .window(let window, let inputs, let geometry):
        let stream = SCStream(
            filter: SCContentFilter(desktopIndependentWindow: window),
            configuration: makeRecordStreamConfiguration(
                geometry: geometry,
                windowSize: inputs.windowFrame.size,
                outputWidth: outW,
                outputHeight: outH,
                maxFps: config.maxFps
            ),
            delegate: delegate
        )
        try stream.addStreamOutput(delegate, type: .screen, sampleHandlerQueue: queue)
        session.emitJSONLine(start, toStderr: true)
        try await stream.startCapture()
        monitor = inputs.cropMode == .content
            ? RecordGeometryMonitor(stream: stream, windowID: window.windowID, inputs: inputs, geometry: geometry, config: config, session: session)
            : nil
        stop = { try await stopStream(stream) }
    case .simulated(let frames):
        session.emitJSONLine(start, toStderr: true)
        let timer: DispatchSourceTimer
        if session.environment["CAPTURE_HELPER_TEST_STALL_BEFORE_FIRST_FRAME"] == "1" {
            timer = DispatchSource.makeTimerSource(queue: queue)
            timer.resume()
        } else {
            timer = runSimulatedInterruptedStream(
                frames: frames,
                fps: config.maxFps,
                queue: queue,
                onFrame: delegate.appendFrame,
                onStop: delegate.streamDidStop
            )
        }
        stop = { timer.cancel() }
    }
    if config.durationSeconds == nil {
        session.logEvent(("type", "record_waiting"), ("message", "Recording; press Ctrl-C to stop"))
    }

    let waitResult = await waitForRecordStop(config: config, delegate: delegate, session: session)
    defer { waitResult.stdinTask?.cancel() }

    await monitor?.stop()
    // A stream ScreenCaptureKit already stopped needs no stop call; a stop that races such an error is moot.
    if delegate.streamFailure() == nil {
        do {
            try await stop()
        } catch {
            if delegate.streamFailure() == nil {
                throw error
            }
        }
    }
    // stopCapture ends delivery; drain queued writer callbacks before finalizing.
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
        queue.async { continuation.resume() }
    }

    if waitResult.firstFrameTimedOut {
        delegate.cancel()
        throw CaptureError.recordFailed("No first video frame arrived within 3 seconds. The selected window may be off-screen, minimized or hidden; check its display and Accessibility permission before retrying.")
    }
    let streamError = delegate.streamFailure()
    if let streamError, delegate.writtenFrames == 0 {
        // Nothing was written, so there is no partial recording to keep.
        throw streamError
    }
    try await delegate.finish()
    let timingPath = try await delegate.writeTiming()

    // Drain any remaining already-buffered control lines (e.g. a snapshot queued right after `stop`)
    // before cancelling the stdin task and emitting the terminal event.
    if config.durationSeconds == nil && config.framed {
        waitResult.stdinTask?.cancel()
        for line in session.drainBufferedStdinLines() {
            handleRecordControlLine(line, delegate: delegate, session: session, stop: {})
        }
    }

    let size = (try? fm.attributesOfItem(atPath: outputURL.path)[.size] as? NSNumber)?.intValue ?? 0
    guard size > 0 else {
        throw CaptureError.recordFailed("recording produced an empty file: \(outputPath)")
    }

    if let streamError {
        session.logStreamInterrupted(
            frames: delegate.writtenFrames,
            mediaTimeMs: delegate.lastMediaTimeMs,
            cause: streamError,
            context: ["output": outputPath, "recording_id": delegate.recordingId, "timing_path": timingPath, "bytes": size]
        )
    } else {
        session.logEvent(
            ("type", "record_complete"),
            ("engine", "native"),
            ("output", outputPath),
            ("frames", delegate.writtenFrames),
            ("recording_id", delegate.recordingId),
            ("timing_path", timingPath),
            ("bytes", size)
        )
    }

    if config.openOutput {
        _ = openFile(path: outputURL.path, session: session)
    }
    return streamError != nil ? streamInterruptedExitCode : 0
}

private enum RecordSource {
    case window(SCWindow, GeometryInputs, SlotGeometry)
    case simulated(frames: Int)
}

private final class NativeRecordDelegate: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    let recordingId = UUID().uuidString
    private let startClock = RecordingClockSample.measure()
    private var latestSourcePts: CMTime?
    private var latestMediaMs: Double?
    private var latestWriterIndex: Int?
    private var snapshotRecords: [[String: Any]] = []
    private let outputURL: URL
    private let maxFps: Int32
    private let session: SessionIO
    private let writer: AVAssetWriter
    private let input: AVAssetWriterInput
    private let adaptor: AVAssetWriterInputPixelBufferAdaptor

    private var firstPts: CMTime?
    private var lastWrittenPts: CMTime = .invalid
    private var didStartWriting = false
    private var didFinish = false
    private var frameCount = 0
    private var streamError: Error?
    private var snapshotsStopped = false
    private var stopHandler: (() -> Void)?
    private let stopLock = NSLock()
    private let latestFrameLock = NSLock()
    private var latestPixelBuffer: CVPixelBuffer?

    var writtenFrames: Int { latestFrameLock.withLock { frameCount } }
    var hasWrittenFrame: Bool { latestFrameLock.withLock { frameCount > 0 } }
    var lastMediaTimeMs: Double {
        latestFrameLock.withLock {
            lastWrittenPts.isValid ? CMTimeGetSeconds(lastWrittenPts) * 1000 : 0
        }
    }

    init(outputURL: URL, width: Int, height: Int, maxFps: Int32, profile: H264Profile, session: SessionIO) throws {
        self.outputURL = outputURL
        self.maxFps = maxFps
        self.session = session

        do {
            self.writer = try AVAssetWriter(outputURL: outputURL, fileType: .mp4)
        } catch {
            throw CaptureError.recordFailed("AVAssetWriter setup failed: \(error.localizedDescription)")
        }

        let settings = recordingVideoSettings(width: width, height: height, maxFps: maxFps, profile: profile)
        self.input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
        self.input.expectsMediaDataInRealTime = true
        self.input.mediaTimeScale = 1_000_000

        self.adaptor = AVAssetWriterInputPixelBufferAdaptor(
            assetWriterInput: input,
            sourcePixelBufferAttributes: [
                kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
                kCVPixelBufferWidthKey as String: width,
                kCVPixelBufferHeightKey as String: height
            ]
        )

        super.init()

        guard writer.canAdd(input) else {
            throw CaptureError.recordFailed("AVAssetWriter cannot add video input")
        }
        writer.add(input)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        streamDidStop(with: error)
    }

    func streamDidStop(with error: Error) {
        stopLock.lock()
        streamError = error
        snapshotsStopped = true
        let stop = stopHandler
        stopLock.unlock()
        session.logErrorMessage(code: "stream_stopped", message: "record stream stopped: \(error)")
        stop?()
    }

    func stopOnStreamError(_ handler: @escaping () -> Void) {
        stopLock.lock()
        stopHandler = handler
        let alreadyStopped = streamError != nil
        stopLock.unlock()
        if alreadyStopped {
            handler()
        }
    }

    func clearStopHandler() {
        stopLock.withLock { stopHandler = nil }
    }

    func streamFailure() -> Error? {
        stopLock.withLock { streamError }
    }

    func stopSnapshots() {
        stopLock.withLock { snapshotsStopped = true }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, !didFinish else { return }
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let status = attachments.first?[.status] as? Int,
              status == SCFrameStatus.complete.rawValue else { return }
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        appendFrame(pixelBuffer, sourcePts: CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
    }

    func appendFrame(_ pixelBuffer: CVPixelBuffer, sourcePts: CMTime) {
        guard !didFinish, sourcePts.isNumeric else { return }
        latestFrameLock.lock()
        defer { latestFrameLock.unlock() }
        if firstPts == nil {
            firstPts = sourcePts
        }
        guard let firstPts else { return }

        let pts = CMTimeSubtract(sourcePts, firstPts)
        latestPixelBuffer = nil
        latestSourcePts = nil
        latestMediaMs = nil
        latestWriterIndex = nil
        if let copy = copyPixelBuffer(pixelBuffer) {
            latestPixelBuffer = copy
            latestSourcePts = sourcePts
            latestMediaMs = CMTimeGetSeconds(pts) * 1000
            latestWriterIndex = nil
        }
        if lastWrittenPts.isValid {
            let delta = CMTimeSubtract(pts, lastWrittenPts)
            // ScreenCaptureKit already applies minimumFrameInterval. A second
            // throttle can drop the final repaint of an otherwise idle window.
            if !delta.isNumeric || CMTimeCompare(delta, .zero) <= 0 {
                return
            }
        }

        if !didStartWriting {
            guard writer.startWriting() else {
                session.logErrorMessage(code: "record_failed", message: "AVAssetWriter failed to start: \(writer.error?.localizedDescription ?? "unknown error")")
                didFinish = true
                return
            }
            writer.startSession(atSourceTime: .zero)
            didStartWriting = true
        }

        guard input.isReadyForMoreMediaData else { return }
        if adaptor.append(pixelBuffer, withPresentationTime: pts) {
            lastWrittenPts = pts
            if latestPixelBuffer != nil { latestWriterIndex = frameCount }
            frameCount += 1
            if frameCount == 1 {
                session.logEvent(
                    ("type", "record_ready"),
                    ("recording_id", recordingId),
                    ("media_time_ms", CMTimeGetSeconds(pts) * 1000),
                    ("source_time_ms", CMTimeGetSeconds(sourcePts) * 1000)
                )
            }
            if frameCount == 1 || frameCount % 300 == 0 {
                session.log("info", "record frames=\(frameCount)")
            }
        } else {
            session.logErrorMessage(code: "record_failed", message: "failed to append video frame: \(writer.error?.localizedDescription ?? "unknown error")")
        }
    }

    func writeSnapshot(to outputPath: String) throws -> [String: Any] {
        stopLock.lock()
        defer { stopLock.unlock() }
        guard !snapshotsStopped else {
            throw CaptureError.snapshotFailed("recording session is no longer active")
        }
        latestFrameLock.lock()
        let pixelBuffer = latestPixelBuffer
        let mediaMs = latestMediaMs
        let sourcePts = latestSourcePts
        let writerIndex = latestWriterIndex
        latestFrameLock.unlock()
        guard let pixelBuffer, let mediaMs, let sourcePts else {
            throw CaptureError.snapshotFailed("recording session has not captured a frame yet")
        }

        let snapshotURL = try session.authorizedOutputURL(for: outputPath)
        let outputDir = snapshotURL.deletingLastPathComponent().path
        let fm = FileManager.default
        if !fm.fileExists(atPath: outputDir) {
            try fm.createDirectory(atPath: outputDir, withIntermediateDirectories: true)
        }
        try removeExistingRegularFile(
            atPath: snapshotURL.path,
            label: "snapshot output path",
            fm: fm,
            makeError: { CaptureError.snapshotFailed($0) }
        )

        let png = try pngDataFromBgraPixelBuffer(pixelBuffer)
        try replaceFile(at: snapshotURL, with: png)
        var event: [String: Any] = [
            "type": "snapshot", "engine": "native", "mode": "record_session",
            "output": outputPath, "bytes": png.count, "recording_id": recordingId,
            "source_time_ms": CMTimeGetSeconds(sourcePts) * 1000,
            "media_time_ms": mediaMs, "writer_accepted": writerIndex != nil
        ]
        if let writerIndex { event["writer_frame_index"] = writerIndex }
        latestFrameLock.withLock { snapshotRecords.append(event) }
        return event
    }

    func writeTiming() async throws -> String {
        let result = try await finalizedRecordingTiming(output: outputURL)
        guard let firstPts else { throw CaptureError.recordFailed("recording has no source clock anchor") }
        let endClock = RecordingClockSample.measure()
        let firstMs = CMTimeGetSeconds(firstPts) * 1000
        let snapshots = latestFrameLock.withLock { snapshotRecords }.map { snapshot -> [String: Any] in
            var row = snapshot
            if let time = row["media_time_ms"] as? Double,
               row["writer_accepted"] as? Bool == true,
               let index = result.frames.firstIndex(where: { abs($0 - time) < 0.01 }) {
                row["encoded_frame_index"] = index
            }
            return row
        }
        let document: [String: Any] = [
            "version": 1, "recording_id": recordingId, "video_file": outputURL.lastPathComponent,
            "video_digest": result.digest, "frames_ms": result.frames, "duration_ms": result.duration,
            "clock": ["source": "coremedia-host-clock",
                      "earliest_zero_unix_ms": firstMs + min(startClock.earliestOffsetMs, endClock.earliestOffsetMs),
                      "latest_zero_unix_ms": firstMs + max(startClock.latestOffsetMs, endClock.latestOffsetMs)],
            "snapshots": snapshots
        ]
        let timingURL = URL(fileURLWithPath: outputURL.path + ".timing.json")
        try replaceFile(
            at: timingURL,
            with: JSONSerialization.data(withJSONObject: document, options: [.sortedKeys])
        )
        return timingURL.path
    }

    func finish() async throws {
        guard didStartWriting else {
            writer.cancelWriting()
            throw CaptureError.recordFailed("recording finished before any frames were captured. The window may be minimized, hidden, offscreen, fully occluded, or not refreshing. Try `capture-helper list --on-screen --human` and select an on-screen window.")
        }
        guard !didFinish else { return }
        didFinish = true
        stopSnapshots()
        clearStopHandler()
        latestFrameLock.withLock { latestPixelBuffer = nil }
        if let firstPts {
            writer.endSession(atSourceTime: CMTimeSubtract(CMClockGetTime(CMClockGetHostTimeClock()), firstPts))
        }
        input.markAsFinished()

        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            writer.finishWriting {
                if let error = self.writer.error {
                    continuation.resume(throwing: CaptureError.recordFailed("AVAssetWriter failed: \(error.localizedDescription)"))
                } else if self.writer.status == .completed {
                    continuation.resume()
                } else {
                    continuation.resume(throwing: CaptureError.recordFailed("AVAssetWriter ended with status \(self.writer.status.rawValue)"))
                }
            }
        }
    }

    func cancel() {
        didFinish = true
        stopSnapshots()
        clearStopHandler()
        latestFrameLock.withLock { latestPixelBuffer = nil }
        writer.cancelWriting()
    }
}

private func copyPixelBuffer(_ source: CVPixelBuffer) -> CVPixelBuffer? {
    let width = CVPixelBufferGetWidth(source)
    let height = CVPixelBufferGetHeight(source)
    let format = CVPixelBufferGetPixelFormatType(source)
    var copy: CVPixelBuffer?
    let attrs: [String: Any] = [
        kCVPixelBufferPixelFormatTypeKey as String: format,
        kCVPixelBufferWidthKey as String: width,
        kCVPixelBufferHeightKey as String: height,
        kCVPixelBufferIOSurfacePropertiesKey as String: [:]
    ]
    guard CVPixelBufferCreate(kCFAllocatorDefault, width, height, format, attrs as CFDictionary, &copy) == kCVReturnSuccess,
          let copy else {
        return nil
    }

    CVPixelBufferLockBaseAddress(source, .readOnly)
    CVPixelBufferLockBaseAddress(copy, [])
    defer {
        CVPixelBufferUnlockBaseAddress(copy, [])
        CVPixelBufferUnlockBaseAddress(source, .readOnly)
    }

    if CVPixelBufferIsPlanar(source) {
        for plane in 0..<CVPixelBufferGetPlaneCount(source) {
            guard let src = CVPixelBufferGetBaseAddressOfPlane(source, plane),
                  let dst = CVPixelBufferGetBaseAddressOfPlane(copy, plane) else { continue }
            let rows = CVPixelBufferGetHeightOfPlane(source, plane)
            let srcStride = CVPixelBufferGetBytesPerRowOfPlane(source, plane)
            let dstStride = CVPixelBufferGetBytesPerRowOfPlane(copy, plane)
            let bytes = min(srcStride, dstStride)
            for row in 0..<rows {
                memcpy(dst.advanced(by: row * dstStride), src.advanced(by: row * srcStride), bytes)
            }
        }
    } else if let src = CVPixelBufferGetBaseAddress(source), let dst = CVPixelBufferGetBaseAddress(copy) {
        let rows = CVPixelBufferGetHeight(source)
        let srcStride = CVPixelBufferGetBytesPerRow(source)
        let dstStride = CVPixelBufferGetBytesPerRow(copy)
        let bytes = min(srcStride, dstStride)
        for row in 0..<rows {
            memcpy(dst.advanced(by: row * dstStride), src.advanced(by: row * srcStride), bytes)
        }
    }
    return copy
}

func pngDataFromBgraPixelBuffer(_ pixelBuffer: CVPixelBuffer) throws -> Data {
    CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }
    guard let baseAddress = CVPixelBufferGetBaseAddress(pixelBuffer) else {
        throw CaptureError.snapshotFailed("recording session frame has no base address")
    }

    let width = CVPixelBufferGetWidth(pixelBuffer)
    let height = CVPixelBufferGetHeight(pixelBuffer)
    let bytesPerRow = CVPixelBufferGetBytesPerRow(pixelBuffer)
    guard width > 0, height > 0 else {
        throw CaptureError.snapshotFailed("recording session frame has invalid dimensions")
    }

    var scanlines = Data(capacity: (width * 4 + 1) * height)
    let bytes = baseAddress.assumingMemoryBound(to: UInt8.self)
    for y in 0..<height {
        scanlines.append(0) // PNG filter type: none
        let row = bytes.advanced(by: y * bytesPerRow)
        for x in 0..<width {
            let pixel = row.advanced(by: x * 4)
            scanlines.append(pixel[2]) // R
            scanlines.append(pixel[1]) // G
            scanlines.append(pixel[0]) // B
            scanlines.append(pixel[3]) // A
        }
    }

    var png = Data([137, 80, 78, 71, 13, 10, 26, 10])
    var ihdr = Data()
    appendBigEndianUInt32(UInt32(width), to: &ihdr)
    appendBigEndianUInt32(UInt32(height), to: &ihdr)
    ihdr.append(8) // bit depth
    ihdr.append(6) // RGBA
    ihdr.append(0) // compression
    ihdr.append(0) // filter
    ihdr.append(0) // interlace
    appendPngChunk(type: "IHDR", payload: ihdr, to: &png)
    appendPngChunk(type: "IDAT", payload: try zlibDeflateStream(scanlines), to: &png)
    appendPngChunk(type: "IEND", payload: Data(), to: &png)
    return png
}

/// A zlib stream (RFC 1950) around Compression's raw DEFLATE at zlib level 5. The scanlines
/// are unchanged, so the PNG decodes to the same pixels the stored stream it replaced held.
private func zlibDeflateStream(_ payload: Data) throws -> Data {
    // DEFLATE adds at most a few bytes per block to incompressible input.
    let capacity = payload.count + payload.count / 64 + 64
    var deflated = Data(count: capacity)
    let written = deflated.withUnsafeMutableBytes { output in
        payload.withUnsafeBytes { input in
            compression_encode_buffer(
                output.bindMemory(to: UInt8.self).baseAddress!, capacity,
                input.bindMemory(to: UInt8.self).baseAddress!, payload.count,
                nil, COMPRESSION_ZLIB
            )
        }
    }
    guard written > 0 else {
        throw CaptureError.snapshotFailed("could not compress the snapshot PNG")
    }
    var data = Data([0x78, 0x5e]) // zlib header: deflate, 32 KB window, level 2-5
    data.append(deflated.prefix(written))
    appendBigEndianUInt32(adler32(payload), to: &data)
    return data
}

private func appendPngChunk(type: String, payload: Data, to png: inout Data) {
    var typeData = Data(type.utf8)
    appendBigEndianUInt32(UInt32(payload.count), to: &png)
    png.append(typeData)
    png.append(payload)
    typeData.append(payload)
    appendBigEndianUInt32(crc32(typeData), to: &png)
}

private func appendBigEndianUInt32(_ value: UInt32, to data: inout Data) {
    data.append(UInt8((value >> 24) & 0xff))
    data.append(UInt8((value >> 16) & 0xff))
    data.append(UInt8((value >> 8) & 0xff))
    data.append(UInt8(value & 0xff))
}

private func adler32(_ data: Data) -> UInt32 {
    var a: UInt32 = 1
    var b: UInt32 = 0
    for byte in data {
        a = (a + UInt32(byte)) % 65_521
        b = (b + a) % 65_521
    }
    return (b << 16) | a
}

private func crc32(_ data: Data) -> UInt32 {
    var crc: UInt32 = 0xffff_ffff
    for byte in data {
        crc ^= UInt32(byte)
        for _ in 0..<8 {
            if crc & 1 == 1 {
                crc = (crc >> 1) ^ 0xedb8_8320
            } else {
                crc >>= 1
            }
        }
    }
    return crc ^ 0xffff_ffff
}

func openFile(path: String, session: SessionIO? = nil) -> Bool {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    process.arguments = [path]
    do {
        try process.run()
        process.waitUntilExit()
        return process.terminationStatus == 0
    } catch {
        if let session {
            session.logErrorMessage(code: "open_output_failed", message: "failed to open output: \(error)")
        } else {
            logErrorMessage(code: "open_output_failed", message: "failed to open output: \(error)")
        }
        return false
    }
}

private func stopStream(_ stream: SCStream) async throws {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
        final class StopState: @unchecked Sendable {
            let lock = NSLock()
            var completed = false
        }

        let state = StopState()
        let complete: @Sendable (Error?) -> Void = { error in
            state.lock.lock()
            guard !state.completed else {
                state.lock.unlock()
                return
            }
            state.completed = true
            state.lock.unlock()
            if let error {
                continuation.resume(throwing: error)
            } else {
                continuation.resume()
            }
        }

        stream.stopCapture { error in
            complete(error)
        }
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 5) {
            complete(CaptureError.recordFailed("timed out waiting for ScreenCaptureKit to stop the recording stream"))
        }
    }
}

private struct RecordWaitResult {
    let firstFrameTimedOut: Bool
    let stdinTask: Task<Void, Never>?
}

private func waitForRecordStop(
    config: Config,
    delegate: NativeRecordDelegate,
    session: SessionIO
) async -> RecordWaitResult {
    final class StopState: @unchecked Sendable {
        var didResume = false
        var timer: DispatchSourceTimer?
        var firstFrameTimer: DispatchSourceTimer?
        var stdinTask: Task<Void, Never>?
        let lock = NSLock()
    }

    let state = StopState()
    let firstFrameTimedOut = await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
        let finish: @Sendable (Bool) -> Void = { [weak delegate] timedOut in
            state.lock.lock()
            guard !state.didResume else {
                state.lock.unlock()
                return
            }
            state.didResume = true
            let timer = state.timer
            let firstFrameTimer = state.firstFrameTimer
            state.timer = nil
            state.firstFrameTimer = nil
            state.lock.unlock()

            delegate?.stopSnapshots()
            delegate?.clearStopHandler()
            timer?.cancel()
            firstFrameTimer?.cancel()
            continuation.resume(returning: timedOut)
        }
        let resumeOnce: @Sendable () -> Void = { finish(false) }

        let timerQueue = DispatchQueue(label: "record-timers-\(delegate.recordingId)")
        let firstFrameTimer = DispatchSource.makeTimerSource(queue: timerQueue)
        firstFrameTimer.schedule(deadline: .now() + 3)
        firstFrameTimer.setEventHandler { [weak delegate] in
            if delegate?.hasWrittenFrame != true { finish(true) }
        }

        let durationTimer: DispatchSourceTimer?
        if let duration = config.durationSeconds {
            let timer = DispatchSource.makeTimerSource(queue: timerQueue)
            timer.schedule(deadline: .now() + duration)
            timer.setEventHandler(handler: resumeOnce)
            durationTimer = timer
        } else {
            durationTimer = nil
        }

        state.lock.lock()
        state.timer = durationTimer
        state.firstFrameTimer = firstFrameTimer
        state.lock.unlock()

        durationTimer?.resume()
        firstFrameTimer.resume()
        delegate.stopOnStreamError(resumeOnce)
        session.onCancel(resumeOnce)

        if config.durationSeconds == nil && config.framed {
            let shouldStartStdin = state.lock.withLock { !state.didResume }
            if shouldStartStdin {
                let task = Task {
                    while let line = await session.nextStdinLine() {
                        if Task.isCancelled { break }
                        handleRecordControlLine(line, delegate: delegate, session: session, stop: resumeOnce)
                    }
                    resumeOnce()
                }
                let cancelImmediately: Bool = state.lock.withLock {
                    if state.didResume {
                        return true
                    }
                    state.stdinTask = task
                    return false
                }
                if cancelImmediately {
                    task.cancel()
                }
            }
        }
    }

    let stdinTask = state.lock.withLock { state.stdinTask }
    return RecordWaitResult(firstFrameTimedOut: firstFrameTimedOut, stdinTask: stdinTask)
}

private func handleRecordControlLine(
    _ line: String,
    delegate: NativeRecordDelegate,
    session: SessionIO,
    stop: () -> Void
) {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return }
    if trimmed == "stop" || trimmed == "quit" || trimmed == "exit" {
        stop()
        return
    }
    if trimmed.hasPrefix("snapshot ") {
        let outputPath = String(trimmed.dropFirst("snapshot ".count)).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !outputPath.isEmpty else {
            session.logErrorMessage(code: "snapshot_failed", message: "record session snapshot requires an output path")
            return
        }
        do {
            session.emitJSONLine(try delegate.writeSnapshot(to: outputPath), toStderr: true)
        } catch {
            session.logError(error, context: ["output": outputPath])
        }
        return
    }
    session.logErrorMessage(code: "unknown_command", message: "unknown record session command: \(trimmed)")
}
