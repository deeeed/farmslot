import AVFoundation
import CoreMedia
import Foundation
import ScreenCaptureKit

extension SlotGeometry {
    /// The recorded part of the window in window points, or nil for the whole window.
    func sourceRect(windowSize: CGSize) -> CGRect? {
        crop.map { plan in
            CGRect(
                x: plan.normalized.minX * windowSize.width,
                y: plan.normalized.minY * windowSize.height,
                width: plan.normalized.width * windowSize.width,
                height: plan.normalized.height * windowSize.height
            )
        }
    }
}

/// Average H.264 bit rate for a recording: small app text needs more than a camera picture of the
/// same size, and a small window still needs enough for its text. Static screens use far less.
func recordingBitRate(width: Int, height: Int) -> Int {
    min(max(width * height * 10, 2_000_000), 16_000_000)
}

func recordingVideoSettings(width: Int, height: Int, maxFps: Int32, profile: H264Profile) -> [String: Any] {
    [
        AVVideoCodecKey: AVVideoCodecType.h264,
        AVVideoWidthKey: width,
        AVVideoHeightKey: height,
        AVVideoCompressionPropertiesKey: [
            AVVideoAverageBitRateKey: recordingBitRate(width: width, height: height),
            AVVideoMaxKeyFrameIntervalKey: max(1, Int(maxFps) * 2),
            // Main and High allow B-frames; a live recording keeps capture order.
            AVVideoAllowFrameReorderingKey: false,
            AVVideoProfileLevelKey: profile.profileLevel as String
        ] as [String: Any]
    ]
}

/// The first profile the encoder really encodes a frame with. `canApply` only compares settings
/// with the file format, and the recording's own writer cannot change profile once it has started.
/// Tries at the recording's own path: a sandboxed recording may write nowhere else.
func encodableRecordingProfile(
    outputURL: URL,
    width: Int,
    height: Int,
    maxFps: Int32,
    encodes: ([String: Any], URL) async -> Bool = encodesRecordingFrame
) async throws -> H264Profile {
    try assertCreatable(outputURL)
    for profile in H264Profile.preferenceOrder
    where await encodes(recordingVideoSettings(width: width, height: height, maxFps: maxFps, profile: profile), outputURL) {
        return profile
    }
    throw CaptureError.recordFailed("the encoder accepts no H.264 profile (high/main/baseline) at \(width)x\(height)")
}

/// A path that cannot be written is the recording's error, not a profile the encoder refused.
private func assertCreatable(_ url: URL) throws {
    let descriptor = open(url.path, O_CREAT | O_EXCL | O_WRONLY, S_IRUSR | S_IWUSR)
    guard descriptor >= 0 else {
        throw CaptureError.recordFailed("cannot create \(url.path): \(String(cString: strerror(errno)))")
    }
    close(descriptor)
    unlink(url.path)
}

/// Writes one blank frame with these settings, then removes the file.
func encodesRecordingFrame(_ settings: [String: Any], at url: URL) async -> Bool {
    // Unlike removeItem, unlink never deletes a directory someone else put at this path.
    defer { unlink(url.path) }
    guard let writer = try? AVAssetWriter(outputURL: url, fileType: .mp4),
          writer.canApply(outputSettings: settings, forMediaType: .video),
          let width = settings[AVVideoWidthKey] as? Int,
          let height = settings[AVVideoHeightKey] as? Int else { return false }
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: nil)
    var frame: CVPixelBuffer?
    CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, nil, &frame)
    guard let frame, writer.canAdd(input) else { return false }
    writer.add(input)
    guard writer.startWriting() else { return false }
    writer.startSession(atSourceTime: .zero)
    guard adaptor.append(frame, withPresentationTime: .zero) else {
        writer.cancelWriting()
        return false
    }
    input.markAsFinished()
    await writer.finishWriting()
    return writer.status == .completed
}

/// The MP4 keeps its first frame size, so a later crop is fitted into that size.
func makeRecordStreamConfiguration(
    geometry: SlotGeometry,
    windowSize: CGSize,
    outputWidth: Int,
    outputHeight: Int,
    maxFps: Int32
) -> SCStreamConfiguration {
    let config = SCStreamConfiguration()
    config.minimumFrameInterval = CMTime(value: 1, timescale: maxFps)
    config.width = outputWidth
    config.height = outputHeight
    config.scalesToFit = true
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.showsCursor = false
    config.queueDepth = 5
    if let sourceRect = geometry.sourceRect(windowSize: windowSize) { config.sourceRect = sourceRect }
    return config
}

func recordGeometryInputs(for window: SCWindow, cropMode: CropMode) -> GeometryInputs {
    let bundleIdentifier = window.owningApplication?.bundleIdentifier
    let isSimulator = bundleIdentifier.flatMap(SimulatorViewer.init(rawValue:)) != nil
    return GeometryInputs(
        scale: pointPixelScale(for: window),
        // Other windows have no device screen to find.
        cropMode: isSimulator ? cropMode : .none,
        udid: nil,
        device: nil,
        pid: window.owningApplication?.processID ?? 0,
        bundleIdentifier: bundleIdentifier,
        windowFrame: window.frame
    )
}

/// Finds the device screen before recording starts. A window that has just opened, moved or resized
/// can miss a lookup or two, and the file keeps its first frame size, so one miss would leave the
/// whole recording uncropped. Updates the window frame in `inputs`.
func settledRecordGeometry(
    _ inputs: inout GeometryInputs,
    attempts: Int = 16,
    interval: Duration = .milliseconds(100),
    windowFrame: () -> CGRect?,
    lookup: (GeometryInputs) -> SlotGeometry
) async throws -> SlotGeometry {
    var geometry = lookup(inputs)
    for _ in 1..<attempts {
        // Waiting does not grant a missing permission.
        if geometry.trusted || geometry.untrustedReason == DoctorCode.accessibilityNotTrusted { break }
        try await Task.sleep(for: interval)
        if let frame = windowFrame() { inputs.windowFrame = frame }
        geometry = lookup(inputs)
    }
    return geometry
}

/// Whether a new lookup replaces the crop in use. After a resize the old crop points at the wrong
/// part of the window, so even an untrusted lookup (the whole window) replaces it at once. At an
/// unchanged size, one slow Accessibility reply must not flash the whole window into the recording.
func shouldApplyRecordCrop(changed: Bool, trusted: Bool, resized: Bool, missedLookups: Int) -> Bool {
    resized || (changed && (trusted || missedLookups > 1))
}

/// Keeps a cropped recording on the device screen when the window is resized, the device rotates
/// or a sidebar moves the screen. State is confined to `queue`.
final class RecordGeometryMonitor: @unchecked Sendable {
    private let queue = DispatchQueue(label: "record-geometry")
    private let timer: DispatchSourceTimer
    private var inputs: GeometryInputs
    private var geometry: SlotGeometry
    private var appliedSize: CGSize
    private var missedLookups = 0

    init(
        stream: SCStream,
        windowID: CGWindowID,
        inputs: GeometryInputs,
        geometry: SlotGeometry,
        config: Config,
        session: SessionIO
    ) {
        self.inputs = inputs
        self.geometry = geometry
        appliedSize = inputs.windowFrame.size
        let (outputWidth, outputHeight) = (geometry.outputWidth, geometry.outputHeight)
        timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(
            deadline: .now() + geometryCheckIntervalSeconds,
            repeating: geometryCheckIntervalSeconds,
            leeway: .milliseconds(100)
        )
        timer.setEventHandler { [weak self] in
            guard let self, let frame = currentWindowFrame(windowID) else { return }
            self.inputs.windowFrame = frame
            let next = resolveSlotGeometry(inputs: self.inputs, windowID: windowID, maxLongEdge: config.maxSize)
            self.missedLookups = next.trusted ? 0 : self.missedLookups + 1
            guard shouldApplyRecordCrop(
                changed: next != self.geometry,
                trusted: next.trusted,
                resized: frame.size != self.appliedSize,
                missedLookups: self.missedLookups
            ) else { return }
            do {
                try updateStreamConfigurationSync(stream, makeRecordStreamConfiguration(
                    geometry: next,
                    windowSize: frame.size,
                    outputWidth: outputWidth,
                    outputHeight: outputHeight,
                    maxFps: config.maxFps
                ))
            } catch {
                // ScreenCaptureKit can still hold the old window size right after a resize; the next check retries.
                session.log("warn", "recording crop update failed, retrying: \(error)")
                return
            }
            self.geometry = next
            self.appliedSize = frame.size
            session.emitJSONLine(["type": "geometry"].merging(next.trustFields) { $1 }, toStderr: true)
        }
        timer.resume()
    }

    /// Returns after any running check, so none touches the stream while it stops.
    func stop() async {
        timer.cancel()
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            queue.async { continuation.resume() }
        }
    }
}
