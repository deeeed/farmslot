import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit
import VideoToolbox

/// Per-slot capture request: quality, crop policy and identity (v1 slots use generation 0).
struct SlotRequest {
    var quality: StreamQuality
    var cropMode: CropMode
    var generation: UInt16
    var targetId: String?
    var udid: String?
    var protocolVersion: Int

    /// v1 keeps its historical sizing (window points), 500 kbps and 2 s keyframes.
    static func v1(_ config: Config) -> SlotRequest {
        SlotRequest(
            quality: StreamQuality(fps: config.maxFps, size: config.maxSize, bitrate: 500_000),
            cropMode: .none,
            generation: 0,
            targetId: nil,
            udid: nil,
            protocolVersion: StreamProtocol.v1
        )
    }

    var keyFrameIntervalSeconds: Int {
        protocolVersion == StreamProtocol.v2 ? 4 : 2
    }

    func encoderSettings(_ geometry: SlotGeometry) -> EncoderSettings {
        EncoderSettings(
            width: geometry.outputWidth,
            height: geometry.outputHeight,
            fps: quality.fps,
            bitrate: quality.bitrate,
            keyFrameIntervalSeconds: keyFrameIntervalSeconds
        )
    }
}

final class WindowSlot: @unchecked Sendable {
    let index: UInt8
    let name: String
    let stream: SCStream?
    let delegate: CaptureDelegate
    let errorDelegate: WindowErrorDelegate
    let generation: UInt16
    let windowID: CGWindowID?
    /// Serializes reconfigure and geometry updates for this slot.
    let controlQueue: DispatchQueue
    /// Mutable capture inputs; only touched on `controlQueue` after setup.
    var request: SlotRequest
    var geometryInputs: GeometryInputs?
    private let stopLock = NSLock()
    private var timers: [DispatchSourceTimer] = []
    private var stopped = false

    init(
        index: UInt8,
        name: String,
        stream: SCStream?,
        delegate: CaptureDelegate,
        errorDelegate: WindowErrorDelegate,
        request: SlotRequest,
        windowID: CGWindowID?,
        geometryInputs: GeometryInputs?
    ) {
        self.index = index
        self.name = name
        self.stream = stream
        self.delegate = delegate
        self.errorDelegate = errorDelegate
        self.request = request
        self.generation = request.generation
        self.windowID = windowID
        self.geometryInputs = geometryInputs
        self.controlQueue = DispatchQueue(label: "capture-slot-control-\(index)")
    }

    var outWidth: Int { delegate.currentState.geometry.outputWidth }
    var outHeight: Int { delegate.currentState.geometry.outputHeight }

    /// Timers are cancelled when the slot stops (simulated frames, geometry monitor).
    func attachTimer(_ timer: DispatchSourceTimer) {
        stopLock.lock()
        if stopped {
            stopLock.unlock()
            timer.cancel()
            return
        }
        timers.append(timer)
        stopLock.unlock()
    }

    var isStopped: Bool {
        stopLock.withLock { stopped }
    }

    func stop() {
        stopLock.lock()
        if stopped {
            stopLock.unlock()
            return
        }
        stopped = true
        let active = timers
        timers = []
        stopLock.unlock()

        active.forEach { $0.cancel() }
        delegate.stopAndInvalidate()
        stream?.stopCapture { _ in }
    }
}

final class CaptureController: @unchecked Sendable {
    let config: Config
    let session: SessionIO
    let id = UUID().uuidString.prefix(8)
    private let lock = NSLock()
    private var slots: [WindowSlot?] = []
    /// Indexes handed out by reserveIndex whose slot is still being set up.
    private var reserved: Set<Int> = []
    private var closed = false
    private var onNonFramedInterrupt: ((Int32) -> Void)?

    init(config: Config, session: SessionIO, onNonFramedInterrupt: ((Int32) -> Void)? = nil) {
        self.config = config
        self.session = session
        self.onNonFramedInterrupt = onNonFramedInterrupt
        session.setKeyframeRequestHandler { [weak self] index in
            self?.slot(at: Int(index))?.delegate.requestKeyframe()
        }
    }

    func setNonFramedInterruptHandler(_ handler: @escaping (Int32) -> Void) {
        lock.withLock { onNonFramedInterrupt = handler }
    }

    var activeWindowCount: Int {
        lock.withLock { slots.compactMap { $0 }.count }
    }

    func hasSlot(at index: Int) -> Bool {
        slot(at: index) != nil
    }

    func slot(at index: Int) -> WindowSlot? {
        lock.withLock { index >= 0 && index < slots.count ? slots[index] : nil }
    }

    /// Generation-checked lookup for v2 slot commands.
    func slot(at index: UInt8, generation: UInt16) -> (SlotCommandCheck, WindowSlot?) {
        let current = slot(at: Int(index))
        let check = checkSlotCommand(currentGeneration: current?.generation, requested: generation)
        return (check, check == .ok ? current : nil)
    }

    private func reserveIndex() throws -> UInt8 {
        try lock.withLock {
            if closed {
                throw CaptureError.setupFailed("capture session is already closed")
            }
            if let freeIndex = slots.indices.first(where: { slots[$0] == nil && !reserved.contains($0) }) {
                reserved.insert(freeIndex)
                return UInt8(freeIndex)
            }
            guard slots.count < 256 else {
                throw CaptureError.setupFailed("maximum of 256 concurrent windows reached")
            }
            let index = slots.count
            slots.append(nil)
            reserved.insert(index)
            return UInt8(index)
        }
    }

    func encoderWarning(_ index: UInt8) -> (String) -> Void {
        { [session] message in
            session.log("warn", "window=\(index) \(message)")
        }
    }

    /// v1 entry point: sizing from window points, no crop.
    func addWindowCapture(name: String, window: SCWindow) async throws -> WindowSlot {
        let request = SlotRequest.v1(config)
        let out = legacyOutputDimensions(pointWidth: window.frame.width, pointHeight: window.frame.height, maxSize: config.maxSize)
        let geometry = SlotGeometry(
            captureWidth: out.width,
            captureHeight: out.height,
            outputWidth: out.width,
            outputHeight: out.height,
            crop: nil,
            untrustedReason: nil
        )
        return try await startWindowCapture(name: name, window: window, request: request, geometry: geometry, geometryInputs: nil)
    }

    func startWindowCapture(
        name: String,
        window: SCWindow,
        request: SlotRequest,
        geometry: SlotGeometry,
        geometryInputs: GeometryInputs?
    ) async throws -> WindowSlot {
        try CaptureLimits.validate(config)
        var index: UInt8? = nil
        do {
            let reserved = try reserveIndex()
            index = reserved
            let settings = request.encoderSettings(geometry)
            let (vtSession, info) = try makeCompressionSession(settings, warn: encoderWarning(reserved))

            let filter = SCContentFilter(desktopIndependentWindow: window)
            let streamConfig = makeStreamConfiguration(geometry: geometry, fps: request.quality.fps)
            let errorDelegate = WindowErrorDelegate(windowIndex: reserved, controller: self)
            let stream = SCStream(filter: filter, configuration: streamConfig, delegate: errorDelegate)
            let delegate = CaptureDelegate(
                vtSession: vtSession,
                state: SlotEncoderState(settings: settings, info: info, geometry: geometry, geomGen: 0),
                windowIndex: reserved,
                framed: config.framed,
                protocolVersion: request.protocolVersion,
                captureGen: request.generation,
                session: session,
                sampleQueue: DispatchQueue(label: "capture-\(id)-\(reserved)")
            )
            do {
                try stream.addStreamOutput(delegate, type: .screen, sampleHandlerQueue: delegate.sampleQueue)
                try await stream.startCapture()
            } catch {
                delegate.stopAndInvalidate()
                throw error
            }

            let slot = WindowSlot(
                index: reserved,
                name: name,
                stream: stream,
                delegate: delegate,
                errorDelegate: errorDelegate,
                request: request,
                windowID: window.windowID,
                geometryInputs: geometryInputs
            )
            try install(slot)
            return slot
        } catch {
            if let index { releaseReservation(index) }
            throw error
        }
    }

    /// Test hook counterpart of startWindowCapture: synthetic frames, then a simulated stream interruption.
    func addSimulatedWindowCapture(frames: Int, request: SlotRequest? = nil) throws -> WindowSlot {
        try CaptureLimits.validate(config)
        let request = request ?? SlotRequest.v1(config)
        let reserved = try reserveIndex()
        do {
            let geometry = SlotGeometry.make(
                windowPixelWidth: simulatedFrameWidth,
                windowPixelHeight: simulatedFrameHeight,
                contentPixels: nil,
                maxLongEdge: max(request.quality.size, max(simulatedFrameWidth, simulatedFrameHeight)),
                untrustedReason: simulatedUntrustedReason(request.cropMode)
            )
            let settings = request.encoderSettings(geometry)
            let (vtSession, info) = try makeCompressionSession(settings, warn: encoderWarning(reserved))
            let errorDelegate = WindowErrorDelegate(windowIndex: reserved, controller: self)
            let delegate = CaptureDelegate(
                vtSession: vtSession,
                state: SlotEncoderState(settings: settings, info: info, geometry: geometry, geomGen: 0),
                windowIndex: reserved,
                framed: config.framed,
                protocolVersion: request.protocolVersion,
                captureGen: request.generation,
                session: session,
                sampleQueue: DispatchQueue(label: "capture-\(id)-\(reserved)")
            )
            let slot = WindowSlot(
                index: reserved,
                name: "simulated",
                stream: nil,
                delegate: delegate,
                errorDelegate: errorDelegate,
                request: request,
                windowID: nil,
                geometryInputs: nil
            )
            try install(slot)
            let timer = runSimulatedInterruptedStream(
                frames: frames,
                fps: request.quality.fps,
                queue: delegate.sampleQueue,
                onFrame: delegate.encode,
                onStop: errorDelegate.streamDidStop
            )
            slot.attachTimer(timer)
            return slot
        } catch {
            releaseReservation(reserved)
            throw error
        }
    }

    private func install(_ slot: WindowSlot) throws {
        slot.errorDelegate.slot = slot
        let shouldStop = lock.withLock { () -> Bool in
            reserved.remove(Int(slot.index))
            if closed { return true }
            slots[Int(slot.index)] = slot
            return false
        }
        if shouldStop {
            slot.stop()
            throw CaptureError.setupFailed("capture session closed during setup")
        }
    }

    private func releaseReservation(_ index: UInt8) {
        lock.withLock { _ = reserved.remove(Int(index)) }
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

    /// v2 generation-checked removal: a stale generation never removes a successor slot.
    func removeWindowCapture(index: UInt8, generation: UInt16) -> SlotCommandCheck {
        let (check, removed): (SlotCommandCheck, WindowSlot?) = lock.withLock {
            let i = Int(index)
            let current = i < slots.count ? slots[i] : nil
            let check = checkSlotCommand(currentGeneration: current?.generation, requested: generation)
            guard check == .ok else { return (check, nil) }
            slots[i] = nil
            return (check, current)
        }
        removed?.stop()
        return check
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
        if detached.slot.request.protocolVersion == StreamProtocol.v2 {
            session.logEvent(("type", "removed"), ("index", index), ("generation", Int(detached.slot.generation)))
        } else {
            session.logEvent(("type", "removed"), ("index", index))
        }
        // A framed session keeps running so its controller can add windows; a plain capture has nothing left to stream.
        if !config.framed && detached.remaining == 0 {
            detached.handler?(streamInterruptedExitCode)
        }
    }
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
