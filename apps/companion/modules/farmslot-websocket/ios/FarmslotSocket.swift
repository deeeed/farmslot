import Foundation

/// Takes the binary messages of one socket, so they never enter JavaScript.
public protocol SocketBinarySink: AnyObject {
  /// Called in order on the socket's queue. Must hand off and return.
  func receive(_ message: Data)
  func ended()
}

/// One WebSocket over URLSession, which negotiates permessage-deflate (RFC 7692) by itself.
/// Every mutable field is used only on `queue`, where URLSession also calls back, so events reach
/// the handler in order and none follows `close`.
final class FarmslotSocket: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
  enum Event {
    case open(extensions: String)
    case message(String)
    /// `error` is empty for a closing handshake. `blocked`: App Transport Security refused the URL.
    case close(code: Int, reason: String, error: String, blocked: Bool)
  }

  private static let abnormalClosure = 1006
  private static let handshakeTimeout: TimeInterval = 30
  /// Apple's default of 1 MiB ends the connection on a larger frame.
  private static let maximumMessageSize = 100 * 1024 * 1024

  private let url: URL
  private let queue = DispatchQueue(label: "net.siteed.farmslot.websocket")
  private var handler: ((Event) -> Void)?
  private var session: URLSession?
  private var task: URLSessionWebSocketTask?
  private var opened = false
  private weak var sink: SocketBinarySink?

  init(url: URL, handler: @escaping (Event) -> Void) {
    self.url = url
    self.handler = handler
  }

  func connect() {
    queue.async { [self] in
      guard self.handler != nil, self.task == nil else { return }
      let configuration = URLSessionConfiguration.ephemeral
      // This timer also runs on an open, idle socket. The gateway client has its own heartbeat, so
      // only the handshake is timed, below.
      configuration.timeoutIntervalForRequest = 24 * 60 * 60
      let callbacks = OperationQueue()
      callbacks.underlyingQueue = self.queue
      callbacks.maxConcurrentOperationCount = 1
      let session = URLSession(configuration: configuration, delegate: self, delegateQueue: callbacks)
      let task = session.webSocketTask(with: self.url)
      task.maximumMessageSize = Self.maximumMessageSize
      self.session = session
      self.task = task
      task.resume()
      self.queue.asyncAfter(deadline: .now() + Self.handshakeTimeout) { [weak self] in
        guard let self, !self.opened else { return }
        self.finish(code: Self.abnormalClosure, error: "WebSocket handshake timed out")
      }
    }
  }

  /// False when the socket has already ended, before its close event reached the client.
  func send(_ text: String) -> Bool {
    queue.sync {
      guard opened, handler != nil, let task else { return false }
      task.send(.string(text)) { [weak self] error in
        guard let self, let error else { return }
        self.queue.async { self.finishAfterFailure(error) }
      }
      return true
    }
  }

  func close(code: Int, reason: String) {
    queue.async { [self] in
      let closeCode = URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .normalClosure
      self.finish(
        code: code, reason: reason, error: "", closeCode: closeCode, closeReason: Data(reason.utf8))
    }
  }

  /// The sink is not retained. One that comes after the end is told so at once.
  func attach(_ sink: SocketBinarySink) {
    queue.async { [self] in
      guard self.handler != nil else { return sink.ended() }
      self.sink = sink
    }
  }

  private func receive() {
    task?.receive { [weak self] result in
      guard let self else { return }
      self.queue.async {
        guard self.handler != nil else { return }
        switch result {
        case .success(.string(let text)):
          self.handler?(.message(text))
          self.receive()
        case .success(.data(let data)):
          // Only a video socket has a sink; a binary frame carries nothing for any other.
          self.sink?.receive(data)
          self.receive()
        case .success:
          self.receive()
        case .failure(let error):
          self.finishAfterFailure(error)
        }
      }
    }
  }

  /// A closing handshake fails the pending receive first; its code and reason follow through the
  /// delegate. Wait for them, but never leave the client without a close event.
  private func finishAfterFailure(_ error: Error) {
    queue.asyncAfter(deadline: .now() + 1) { [weak self] in
      guard let self, self.handler != nil else { return }
      let code = self.task?.closeCode.rawValue ?? 0
      self.finish(
        code: code > 0 ? code : Self.abnormalClosure,
        reason: self.task?.closeReason.flatMap { String(data: $0, encoding: .utf8) } ?? "",
        error: code > 0 ? "" : error.localizedDescription)
    }
  }

  private func finish(
    code: Int, reason: String = "", error: String, blocked: Bool = false,
    closeCode: URLSessionWebSocketTask.CloseCode = .normalClosure, closeReason: Data? = nil
  ) {
    guard let handler else { return }
    self.handler = nil
    task?.cancel(with: closeCode, reason: closeReason)
    // The session holds its delegate until it is invalidated.
    session?.finishTasksAndInvalidate()
    sink?.ended()
    sink = nil
    handler(.close(code: code, reason: reason, error: error, blocked: blocked))
  }

  func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask,
    didOpenWithProtocol protocol: String?
  ) {
    guard handler != nil, !opened else { return }
    opened = true
    let response = webSocketTask.response as? HTTPURLResponse
    handler?(
      .open(extensions: response?.value(forHTTPHeaderField: "Sec-WebSocket-Extensions") ?? ""))
    receive()
  }

  func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?
  ) {
    finish(
      code: closeCode.rawValue > 0 ? closeCode.rawValue : 1005,
      reason: reason.flatMap { String(data: $0, encoding: .utf8) } ?? "", error: "")
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    let blocked =
      (error as? URLError)?.code == .appTransportSecurityRequiresSecureConnection
    finish(
      code: Self.abnormalClosure, error: error?.localizedDescription ?? "WebSocket connection ended",
      blocked: blocked)
  }

  /// A redirect could move a wss:// sign-in to cleartext ws:// (see withNoWebSocketRedirects.cjs).
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}
