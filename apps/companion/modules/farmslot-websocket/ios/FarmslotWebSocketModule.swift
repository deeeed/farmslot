import ExpoModulesCore

public final class FarmslotWebSocketModule: Module {
  private let lock = NSLock()
  private var sockets: [Int: FarmslotSocket] = [:]

  public func definition() -> ModuleDefinition {
    Name("FarmslotWebSocket")

    Events("onOpen", "onMessage", "onClose")

    Function("connect") { (id: Int, address: String) in
      guard let url = URL(string: address), let scheme = url.scheme?.lowercased(),
        scheme == "ws" || scheme == "wss"
      else {
        throw Exception(name: "ERR_WEBSOCKET_URL", description: "Invalid WebSocket URL")
      }
      let socket = FarmslotSocket(url: url) { [weak self] event in self?.deliver(event, from: id) }
      self.lock.withLock { self.sockets[id] = socket }
      socket.connect()
    }

    Function("send") { (id: Int, text: String) -> Bool in
      self.socket(id)?.send(text) ?? false
    }

    Function("close") { (id: Int, code: Int, reason: String) in
      self.socket(id)?.close(code: code, reason: reason)
    }

    OnDestroy {
      let open = self.lock.withLock { () -> [FarmslotSocket] in
        defer { self.sockets.removeAll() }
        return Array(self.sockets.values)
      }
      for socket in open { socket.close(code: 1001, reason: "") }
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
      lock.withLock { sockets[id] = nil }
      sendEvent(
        "onClose",
        ["id": id, "code": code, "reason": reason, "error": error, "blocked": blocked])
    }
  }
}
