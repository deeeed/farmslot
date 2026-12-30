import ExpoModulesCore
import FarmslotWebSocket

@available(iOS 17.4, *)
extension VideoEngine: SocketBinarySink {
  /// JavaScript owns what the end of the connection means; the last picture stays until it acts.
  func ended() {}
}

/// One playback attempt, owned by JavaScript. `release()` ends it.
public final class DeviceVideoPlayer: SharedObject {
  /// A `VideoEngine`: a stored property cannot be limited to newer systems.
  private var storage: AnyObject?
  /// JavaScript releases the player on its own thread while the view reads `engine` on the main one.
  private let lock = NSLock()
  private var observers: [NSObjectProtocol] = []

  @available(iOS 17.4, *)
  var engine: VideoEngine? { lock.withLock { storage } as? VideoEngine }

  @available(iOS 17.4, *)
  init(sourceId: Int) {
    super.init()
    let engine = VideoEngine { [weak self] event in self?.send(event) }
    storage = engine
    VideoSockets.attach(engine, to: sourceId)
    observe(UIApplication.didEnterBackgroundNotification) { [weak engine] in
      engine?.setActive(false)
    }
    observe(UIApplication.willEnterForegroundNotification) { [weak engine] in
      engine?.setActive(true)
    }
    observe(ProcessInfo.thermalStateDidChangeNotification) { [weak self] in self?.sendThermal() }
  }

  @available(iOS 17.4, *)
  func arm(_ resourceIndex: Int) {
    engine?.arm(resourceIndex)
    // Nobody was listening at construction, and a phone that is already hot sends no change.
    if thermalName != "nominal" { sendThermal() }
  }

  public override func sharedObjectDidRelease() { stop() }

  deinit { stop() }

  private func stop() {
    observers.forEach(NotificationCenter.default.removeObserver)
    observers = []
    if #available(iOS 17.4, *) { engine?.stop() }
    lock.withLock { storage = nil }
  }

  private func observe(_ name: Notification.Name, _ handle: @escaping () -> Void) {
    observers.append(
      NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { _ in
        handle()
      })
  }

  private var thermalName: String {
    switch ProcessInfo.processInfo.thermalState {
    case .serious: "serious"
    case .critical: "critical"
    default: "nominal"
    }
  }

  private func sendThermal() { emit(event: "thermal", payload: thermalName) }

  private func send(_ event: VideoEvent) {
    switch event {
    case .painted(let picture):
      emit(
        event: "painted",
        payload: [
          "captureGen": picture.captureGen, "geomGen": picture.geomGen,
          "geometryTrusted": picture.geometryTrusted, "width": picture.width,
          "height": picture.height,
        ] as [String: Any])
    case .inputSuspended: emit(event: "inputSuspended")
    case .progress(let stats): emit(event: "progress", payload: stats)
    case .needKeyframe: emit(event: "needKeyframe")
    case .decodeError(let message, let code):
      emit(event: "decodeError", payload: ["message": message, "code": code] as [String: Any])
    }
  }
}
