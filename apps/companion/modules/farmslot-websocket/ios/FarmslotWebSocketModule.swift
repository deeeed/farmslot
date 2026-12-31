import ExpoModulesCore

/// Where a native consumer finds the socket JavaScript opened.
public enum VideoSockets {
  private static let lock = NSLock()
  private static var sockets: [Int: FarmslotSocket] = [:]

  /// `sourceId` is the one `openVideoSocket` returned.
  public static func attach(_ sink: SocketBinarySink, to sourceId: Int) {
    guard let socket = lock.withLock({ sockets[sourceId] }) else { return sink.ended() }
    socket.attach(sink)
  }

  static func add(_ socket: FarmslotSocket, id: Int) {
    lock.withLock { sockets[id] = socket }
  }

  /// A reloaded app counts its ids from the start again, so an old socket may not remove a new one.
  static func remove(_ socket: FarmslotSocket, id: Int) {
    lock.withLock { if sockets[id] === socket { sockets[id] = nil } }
  }
}

public final class FarmslotWebSocketModule: Module {
  private let lock = NSLock()
  private var sockets: [Int: FarmslotSocket] = [:]

  public func definition() -> ModuleDefinition {
    Name("FarmslotWebSocket")

    Events("onOpen", "onMessage", "onClose")

    Constant("binarySinks") { true }

    Constant("deviceKey") { true }

    AsyncFunction("deviceKeyPublic") { () -> [String: String] in try DeviceKey.publicKey() }

    AsyncFunction("deviceKeySign") { (text: String) -> String in try DeviceKey.sign(text) }

    Function("sha256") { (text: String) -> String in DeviceKey.sha256(text) }

    Function("randomId") { () -> String in DeviceKey.randomId() }

    Function("connect") { (id: Int, address: String) in
      guard let url = URL(string: address), let scheme = url.scheme?.lowercased(),
        scheme == "ws" || scheme == "wss"
      else {
        throw Exception(name: "ERR_WEBSOCKET_URL", description: "Invalid WebSocket URL")
      }
      let socket = FarmslotSocket(url: url) { [weak self] event in self?.deliver(event, from: id) }
      self.lock.withLock { self.sockets[id] = socket }
      VideoSockets.add(socket, id: id)
      socket.connect()
    }

    Function("send") { (id: Int, text: String) -> Bool in
      self.socket(id)?.send(text) ?? false
    }

    Function("close") { (id: Int, code: Int, reason: String) in
      self.socket(id)?.close(code: code, reason: reason)
    }

    OnDestroy {
      let open = self.lock.withLock { () -> [Int: FarmslotSocket] in
        defer { self.sockets.removeAll() }
        return self.sockets
      }
      for (id, socket) in open {
        VideoSockets.remove(socket, id: id)
        socket.close(code: 1001, reason: "")
      }
    }
  }

  private func socket(_ id: Int) -> FarmslotSocket? {
    lock.withLock { sockets[id] }
  }

  private func deliver(_ event: FarmslotSocket.Event, from id: Int) {
    switch event {
    case .open(let extensions):
      sendEvent("onOpen", ["id": id, "extensions": extensions])
    case .message(let text):
      sendEvent("onMessage", ["id": id, "data": text])
    case .close(let code, let reason, let error, let blocked):
      let ended = lock.withLock { sockets.removeValue(forKey: id) }
      if let ended { VideoSockets.remove(ended, id: id) }
      sendEvent(
        "onClose",
        ["id": id, "code": code, "reason": reason, "error": error, "blocked": blocked])
    }
  }
}
