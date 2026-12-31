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

/// Keeps a cropped recording on the device screen when the window is resized, the device rotates
/// or a sidebar moves the screen. State is confined to `queue`.
final class RecordGeometryMonitor: @unchecked Sendable {
    private let queue = DispatchQueue(label: "record-geometry")
    private let timer: DispatchSourceTimer
    private var inputs: GeometryInputs
    private var geometry: SlotGeometry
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
            // One slow Accessibility reply must not flash the whole window into the recording.
            self.missedLookups = next.trusted ? 0 : self.missedLookups + 1
            guard next != self.geometry, next.trusted || self.missedLookups > 1 else { return }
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
