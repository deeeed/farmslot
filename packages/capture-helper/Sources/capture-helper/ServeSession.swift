import Foundation

/// Broker-side request intake for one `serve` connection. The connection's reader thread feeds it
/// and never blocks, so disconnects and signals are still seen while a request runs.
final class ServeInput: @unchecked Sendable {
    enum Event {
        case request(ServeRequest)
        case rejected(ServeRejection)
        case overflow
    }

    let events: AsyncStream<Event>
    private let continuation: AsyncStream<Event>.Continuation
    private let lock = NSLock()
    private var splitter = ServeLineSplitter()
    private var outstanding = 0
    private var outstandingIDs: Set<ServeID> = []
    private var closed = false

    init() {
        (events, continuation) = AsyncStream.makeStream(of: Event.self)
    }

    func feed(_ data: Data) {
        lock.withLock {
            guard !closed else { return }
            for line in splitter.feed(data) where !closed {
                acceptLocked(line)
            }
        }
    }

    func finish() {
        lock.withLock {
            guard !closed else { return }
            if let line = splitter.finish() { acceptLocked(line) }
            closed = true
            continuation.finish()
        }
    }

    /// Call before writing the answer: the client may reuse the id as soon as it reads it.
    func complete(_ request: ServeRequest?) {
        lock.withLock {
            outstanding -= 1
            if let request { outstandingIDs.remove(request.id) }
        }
    }

    private func acceptLocked(_ line: ServeLine) {
        guard outstanding < ServeProtocol.maxOutstandingRequests else {
            closed = true
            continuation.yield(.overflow)
            continuation.finish()
            return
        }
        outstanding += 1
        guard case .line(let data) = line else {
            continuation.yield(.rejected(ServeLine.oversizedRejection))
            return
        }
        switch ServeRequest.parse(data) {
        case .failure(let rejection):
            continuation.yield(.rejected(rejection))
        case .success(let request):
            guard outstandingIDs.insert(request.id).inserted else {
                continuation.yield(.rejected(ServeRejection(
                    id: request.id,
                    code: "duplicate_id",
                    message: "id is already used by an unanswered request"
                )))
                return
            }
            continuation.yield(.request(request))
        }
    }
}

/// Answers every request line exactly once, in request order. Nothing observed for one request is
/// kept for the next: each one enumerates windows, and each snapshot captures, again.
func runServe(session: SessionIO) async -> Int32 {
    guard let input = session.serveInput, let broker = session.brokerInfo else {
        session.logErrorMessage(code: "setup_failed", message: "serve requires a broker session")
        return 1
    }
    session.writeStdout(jsonLineData([
        "type": "hello",
        "protocol": ServeProtocol.capability,
        "ops": ["snapshot", "resolve", "list"],
        "brokerVersion": BuildInfo.version,
        "brokerPid": Int(broker.pid),
        "brokerStartedAtUnixSeconds": broker.startedAtUnixSeconds,
        "maxRequestBytes": ServeProtocol.maxRequestBytes,
        "maxResponseBytes": ServeProtocol.maxResponseBytes
    ]))

    for await event in input.events {
        if session.isCancelled { return 1 }
        switch event {
        case .rejected(let rejection):
            input.complete(nil)
            session.writeStdout(serveFailureLine(rejection))
        case .request(let request):
            let line: Data
            do {
                let result = try await serveResult(request, session: session)
                if session.isCancelled { throw CancellationError() }
                line = serveSuccessLine(id: request.id, result: result)
            } catch {
                line = serveFailureLine(id: request.id, error: serveErrorObject(error))
            }
            input.complete(request)
            session.writeStdout(line)
        case .overflow:
            session.writeStdout(serveFatalLine(
                code: "too_many_requests",
                message: "more than \(ServeProtocol.maxOutstandingRequests) unanswered requests"
            ))
            return 1
        }
    }
    return session.isCancelled ? 1 : 0
}

private func serveResult(_ request: ServeRequest, session: SessionIO) async throws -> [String: Any] {
    switch request.op {
    case .list:
        return try await windowListObject(request.config, session: session)
    case .resolve:
        return try await resolvedTargetObject(request.config, session: session)
    case .snapshot:
        return try await stagedSnapshotObject(
            request.config,
            session: session,
            timeoutSeconds: ServeProtocol.snapshotTimeoutSeconds
        )
    }
}
