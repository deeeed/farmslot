import AppKit
import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit
import VideoToolbox

/// Inputs needed to recompute a v2 slot's geometry (window size, crop, trust).
struct GeometryInputs {
    var scale: CGFloat
    var cropMode: CropMode
    var udid: String?
    var device: SimulatorDeviceInfo?
    var pid: pid_t
    var bundleIdentifier: String?
    /// Last seen window frame in global points (top-left origin).
    var windowFrame: CGRect
}

let geometryCheckIntervalSeconds = 1.0

func makeStreamConfiguration(geometry: SlotGeometry, fps: Int32) -> SCStreamConfiguration {
    let config = SCStreamConfiguration()
    config.width = geometry.captureWidth
    config.height = geometry.captureHeight
    config.minimumFrameInterval = CMTime(value: 1, timescale: max(1, fps))
    config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    config.showsCursor = false
    config.queueDepth = 2
    return config
}

/// Backing pixels per point for the window: `SCContentFilter.pointPixelScale` on macOS 14+,
/// else the scale of the display containing the window center.
func pointPixelScale(for window: SCWindow) -> CGFloat {
    if #available(macOS 14.0, *) {
        let scale = CGFloat(SCContentFilter(desktopIndependentWindow: window).pointPixelScale)
        if scale > 0 { return scale }
    }
    var display = CGDirectDisplayID()
    var count: UInt32 = 0
    let center = CGPoint(x: window.frame.midX, y: window.frame.midY)
    if CGGetDisplaysWithPoint(center, 1, &display, &count) == .success, count > 0,
       let mode = CGDisplayCopyDisplayMode(display), mode.width > 0 {
        return CGFloat(mode.pixelWidth) / CGFloat(mode.width)
    }
    return NSScreen.main?.backingScaleFactor ?? 1
}

/// Current on-screen frame for a window id (global points), or nil when the window is gone.
func currentWindowFrame(_ windowID: CGWindowID) -> CGRect? {
    guard let list = CGWindowListCopyWindowInfo(.optionIncludingWindow, windowID) as? [[String: Any]],
          let info = list.first(where: { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == windowID }),
          let bounds = info[kCGWindowBounds as String] as? NSDictionary else { return nil }
    return CGRect(dictionaryRepresentation: bounds as CFDictionary)
}

/// Computes slot geometry; it carries the reason when content crop was requested but is untrusted.
func resolveSlotGeometry(inputs: GeometryInputs, windowID: CGWindowID, maxLongEdge: Int) -> SlotGeometry {
    let pixels = windowPixelSize(pointSize: inputs.windowFrame.size, scale: inputs.scale)
    func uncropped(_ untrustedReason: String?) -> SlotGeometry {
        SlotGeometry.make(windowPixelWidth: pixels.width, windowPixelHeight: pixels.height, contentPixels: nil, maxLongEdge: maxLongEdge, untrustedReason: untrustedReason)
    }
    guard inputs.cropMode == .content else { return uncropped(nil) }
    if inputs.udid != nil && inputs.device == nil {
        return uncropped("udid_not_found")
    }
    let located = locateSimulatorContent(
        windowID: windowID,
        pid: inputs.pid,
        bundleIdentifier: inputs.bundleIdentifier,
        windowFrame: inputs.windowFrame,
        device: inputs.device
    )
    switch located {
    case .untrusted(let reason):
        return uncropped(reason)
    case .located(let rect):
        guard let content = contentPixelRect(contentPoints: rect, scale: inputs.scale, windowPixelWidth: pixels.width, windowPixelHeight: pixels.height) else {
            return uncropped("content_rect_empty")
        }
        return SlotGeometry.make(windowPixelWidth: pixels.width, windowPixelHeight: pixels.height, contentPixels: content, maxLongEdge: maxLongEdge)
    }
}

private final class ErrorBox: @unchecked Sendable {
    var error: Error?
}

/// Applies a new SCStreamConfiguration synchronously (called on a slot control queue, never the cooperative pool).
func updateStreamConfigurationSync(_ stream: SCStream, _ configuration: SCStreamConfiguration) throws {
    let semaphore = DispatchSemaphore(value: 0)
    let box = ErrorBox()
    stream.updateConfiguration(configuration) { error in
        box.error = error
        semaphore.signal()
    }
    guard semaphore.wait(timeout: .now() + 5) == .success else {
        throw CaptureError.setupFailed("SCStream.updateConfiguration timed out")
    }
    if let error = box.error { throw error }
}

extension CaptureController {
    func slotEventFields(_ slot: WindowSlot) -> [String: Any] {
        let state = slot.delegate.currentState
        var fields = state.info.eventFields
        fields["index"] = Int(slot.index)
        fields["generation"] = Int(slot.generation)
        fields["width"] = state.geometry.outputWidth
        fields["height"] = state.geometry.outputHeight
        fields["geomGen"] = Int(state.geomGen)
        fields.merge(state.geometry.trustFields) { $1 }
        fields["fps"] = Int(slot.request.quality.fps)
        fields["bitrate"] = slot.request.quality.bitrate
        return fields
    }

    func addV2Window(_ add: V2AddCommand) async throws -> WindowSlot {
        let request = SlotRequest(
            quality: add.quality,
            cropMode: add.cropMode,
            generation: add.generation,
            targetId: add.targetId,
            udid: add.udid,
            protocolVersion: StreamProtocol.v2
        )
        if let frames = simulatedInterruptFrameCount(environment: session.environment) {
            return try addSimulatedWindowCapture(frames: frames, request: request)
        }
        let window: SCWindow
        switch add.select {
        case .pid(let pid): window = try await findWindowByPid(pid)
        case .windowId(let id): window = try await findWindowById(id)
        case .title(let title, let appName): window = try await findWindowByName(title, appName: appName)
        }
        let device = add.cropMode == .content ? add.udid.flatMap { loadSimulatorDeviceInfo(udid: $0, environment: session.environment) } : nil
        let inputs = GeometryInputs(
            scale: pointPixelScale(for: window),
            cropMode: add.cropMode,
            udid: add.udid,
            device: device,
            pid: window.owningApplication?.processID ?? 0,
            bundleIdentifier: window.owningApplication?.bundleIdentifier,
            windowFrame: window.frame
        )
        let geometry = resolveSlotGeometry(inputs: inputs, windowID: window.windowID, maxLongEdge: add.quality.size)
        if let untrustedReason = geometry.untrustedReason {
            session.log("warn", "target \(add.targetId) streams uncropped with geometryTrusted=false: \(untrustedReason)")
        }
        let slot = try await startWindowCapture(
            name: window.title ?? add.targetId,
            window: window,
            request: request,
            geometry: geometry,
            geometryInputs: inputs
        )
        startGeometryMonitor(slot)
        return slot
    }

    /// Runs on `slot.controlQueue`. Re-creates the encoder (and stream config) for new quality;
    /// the next emitted frame is an IDR.
    func reconfigure(_ slot: WindowSlot, quality: StreamQuality) throws {
        guard !slot.isStopped else { throw CaptureError.setupFailed("slot \(slot.index) was removed") }
        var request = slot.request
        request.quality = quality
        let geometry: SlotGeometry
        if let inputs = slot.geometryInputs, let windowID = slot.windowID {
            var refreshed = inputs
            if let frame = currentWindowFrame(windowID) { refreshed.windowFrame = frame }
            geometry = resolveSlotGeometry(inputs: refreshed, windowID: windowID, maxLongEdge: quality.size)
            slot.geometryInputs = refreshed
        } else {
            geometry = SlotGeometry.make(
                windowPixelWidth: simulatedFrameWidth,
                windowPixelHeight: simulatedFrameHeight,
                contentPixels: nil,
                maxLongEdge: max(quality.size, max(simulatedFrameWidth, simulatedFrameHeight)),
                untrustedReason: simulatedUntrustedReason(request.cropMode)
            )
        }
        let settings = request.encoderSettings(geometry)
        let (vtSession, info) = try makeCompressionSession(settings, warn: encoderWarning(slot.index))
        if let stream = slot.stream {
            do {
                try updateStreamConfigurationSync(stream, makeStreamConfiguration(geometry: geometry, fps: quality.fps))
            } catch {
                VTCompressionSessionInvalidate(vtSession)
                throw error
            }
        }
        slot.request = request
        slot.delegate.apply(settings: settings, info: info, geometry: geometry, newSession: vtSession)
        slot.delegate.requestKeyframe()
    }

    func startGeometryMonitor(_ slot: WindowSlot) {
        guard slot.geometryInputs != nil, slot.windowID != nil else { return }
        let timer = DispatchSource.makeTimerSource(queue: slot.controlQueue)
        timer.schedule(deadline: .now() + geometryCheckIntervalSeconds, repeating: geometryCheckIntervalSeconds, leeway: .milliseconds(100))
        timer.setEventHandler { [weak self, weak slot] in
            guard let self, let slot else { return }
            self.checkGeometry(slot)
        }
        slot.attachTimer(timer)
        timer.resume()
    }

    /// Runs on `slot.controlQueue`: detects window resize/rotation or crop changes outside a reconfigure.
    private func checkGeometry(_ slot: WindowSlot) {
        guard !slot.isStopped, var inputs = slot.geometryInputs, let windowID = slot.windowID,
              let frame = currentWindowFrame(windowID) else { return }
        inputs.windowFrame = frame
        let geometry = resolveSlotGeometry(inputs: inputs, windowID: windowID, maxLongEdge: slot.request.quality.size)
        slot.geometryInputs = inputs
        let current = slot.delegate.currentState
        guard geometry != current.geometry else { return }

        let settings = slot.request.encoderSettings(geometry)
        var info = current.info
        var newSession: VTCompressionSession? = nil
        do {
            if geometry.outputWidth != current.geometry.outputWidth || geometry.outputHeight != current.geometry.outputHeight {
                let created = try makeCompressionSession(settings, warn: encoderWarning(slot.index))
                newSession = created.session
                info = created.info
            }
            if let stream = slot.stream,
               geometry.captureWidth != current.geometry.captureWidth || geometry.captureHeight != current.geometry.captureHeight {
                try updateStreamConfigurationSync(stream, makeStreamConfiguration(geometry: geometry, fps: slot.request.quality.fps))
            }
        } catch {
            if let newSession { VTCompressionSessionInvalidate(newSession) }
            session.logErrorMessage(
                code: "geometry_update_failed",
                message: "window[\(slot.index)] geometry update failed: \(error)",
                context: ["index": Int(slot.index), "generation": Int(slot.generation)]
            )
            return
        }
        let applied = slot.delegate.apply(settings: settings, info: info, geometry: geometry, newSession: newSession)
        slot.delegate.requestKeyframe()
        if let untrustedReason = geometry.untrustedReason, untrustedReason != current.geometry.untrustedReason {
            session.log("warn", "window=\(slot.index) geometry untrusted: \(untrustedReason)")
        }
        var event: [String: Any] = [
            "type": "geometry",
            "index": Int(slot.index),
            "generation": Int(slot.generation),
            "geomGen": Int(applied.geomGen),
            "width": geometry.outputWidth,
            "height": geometry.outputHeight
        ]
        event.merge(geometry.trustFields) { $1 }
        session.emitJSONLine(event, toStderr: true)
    }
}
