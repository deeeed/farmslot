import Foundation

/// `capture-helper serve`: newline-delimited JSON requests over one broker connection.
enum ServeProtocol {
    static let capability = "serve_ndjson_v1"
    /// One request line, excluding its newline.
    static let maxRequestBytes = 64 * 1024
    /// One response line, including its newline.
    static let maxResponseBytes = 8 * 1024 * 1024
    /// Unanswered requests the broker accepts on one connection before it ends the session.
    static let maxOutstandingRequests = 64
    /// Unanswered requests the `serve` process forwards before it stops reading stdin.
    static let clientWindow = 32
    static let maxInboundFrameBytes = 128 * 1024
    static let maxRequestIDBytes = 128
    static let snapshotTimeoutSeconds: Double = 15
}

enum ServeID: Hashable, Decodable {
    case integer(Int64)
    case string(String)

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let value = try? container.decode(Int64.self) {
            self = .integer(value)
            return
        }
        let value = try container.decode(String.self)
        guard !value.isEmpty, value.utf8.count <= ServeProtocol.maxRequestIDBytes else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "invalid request id length")
        }
        self = .string(value)
    }

    /// Byte equality: `String` would treat composed and decomposed forms as one id, callers do not.
    static func == (lhs: ServeID, rhs: ServeID) -> Bool {
        switch (lhs, rhs) {
        case (.integer(let left), .integer(let right)): return left == right
        case (.string(let left), .string(let right)): return left.utf8.elementsEqual(right.utf8)
        default: return false
        }
    }

    func hash(into hasher: inout Hasher) {
        switch self {
        case .integer(let value): hasher.combine(value)
        case .string(let value): hasher.combine(Array(value.utf8))
        }
    }

    var jsonValue: Any {
        switch self {
        case .integer(let value): return value
        case .string(let value): return value
        }
    }
}

enum ServeOp: String {
    case snapshot
    case resolve
    case list
}

struct ServeRejection: Error, Equatable {
    /// Nil when the line carried no usable id.
    let id: ServeID?
    let code: String
    let message: String
}

private struct ServeKey: CodingKey {
    let stringValue: String
    var intValue: Int? { nil }
    init(_ value: String) { stringValue = value }
    init?(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { nil }
}

struct ServeRequest: Decodable {
    let id: ServeID
    let op: ServeOp
    let config: Config

    static func parse(_ line: Data) -> Result<ServeRequest, ServeRejection> {
        do {
            return .success(try JSONDecoder().decode(ServeRequest.self, from: line))
        } catch let rejection as ServeRejection {
            return .failure(rejection)
        } catch {
            return .failure(ServeRejection(id: nil, code: "invalid_json", message: "request line is not valid JSON"))
        }
    }

    init(from decoder: Decoder) throws {
        guard let container = try? decoder.container(keyedBy: ServeKey.self) else {
            throw ServeRejection(id: nil, code: "invalid_request", message: "request must be a JSON object")
        }
        guard let id = try? container.decode(ServeID.self, forKey: ServeKey("id")) else {
            throw ServeRejection(
                id: nil,
                code: "invalid_request",
                message: "id must be an integer or a non-empty string of at most \(ServeProtocol.maxRequestIDBytes) bytes"
            )
        }
        if let unknown = container.allKeys.map(\.stringValue).sorted().first(where: { !["id", "op", "params"].contains($0) }) {
            throw ServeRejection(id: id, code: "invalid_request", message: "unknown request field: \(unknown)")
        }
        guard let rawOp = try? container.decode(String.self, forKey: ServeKey("op")) else {
            throw ServeRejection(id: id, code: "invalid_request", message: "op must be a string")
        }
        guard let op = ServeOp(rawValue: rawOp) else {
            throw ServeRejection(id: id, code: "unknown_op", message: "unknown op: \(rawOp); supported: snapshot, resolve, list")
        }

        var params: KeyedDecodingContainer<ServeKey>?
        if container.contains(ServeKey("params")) {
            guard let nested = try? container.nestedContainer(keyedBy: ServeKey.self, forKey: ServeKey("params")) else {
                throw ServeRejection(id: id, code: "invalid_params", message: "params must be an object")
            }
            params = nested
        }
        self.id = id
        self.op = op
        self.config = try ServeParams(id: id, op: op, container: params).makeConfig()
    }
}

/// Unknown, mistyped or conflicting params are rejected: a misspelled selector must never widen a target.
private struct ServeParams {
    let id: ServeID
    let op: ServeOp
    let container: KeyedDecodingContainer<ServeKey>?

    func makeConfig() throws -> Config {
        var config = Config()
        switch op {
        case .list:
            try allowOnly(["onScreen", "capturable", "appName", "windowName"])
            config.command = .list
            config.listOnScreenOnly = try value(Bool.self, "onScreen", "a boolean") ?? false
            config.listCapturableOnly = try value(Bool.self, "capturable", "a boolean") ?? false
            config.initialAppName = try text("appName")
            config.initialNames = try text("windowName").map { [$0] } ?? []
        case .resolve:
            try allowOnly(["windowId", "pid", "windowName", "appName"])
            config.command = .resolve
            try applySelector(to: &config)
        case .snapshot:
            try allowOnly(["windowId", "pid", "windowName", "appName", "output"])
            config.command = .snapshot
            try applySelector(to: &config)
            guard let output = try text("output"), output.hasPrefix("/"), !output.contains("\0") else {
                throw invalid("snapshot requires output: an absolute file path")
            }
            config.outputPath = output
        }
        return config
    }

    private func applySelector(to config: inout Config) throws {
        config.initialWindowId = try value(UInt32.self, "windowId", "an unsigned 32-bit integer")
        config.initialPid = try value(Int32.self, "pid", "a 32-bit integer")
        config.initialNames = try text("windowName").map { [$0] } ?? []
        config.initialAppName = try text("appName")
        let selectors = [config.initialWindowId != nil, config.initialPid != nil, !config.initialNames.isEmpty]
        guard selectors.filter({ $0 }).count == 1 else {
            throw invalid("\(op.rawValue) requires exactly one of windowId, pid or windowName")
        }
        guard config.initialAppName == nil || !config.initialNames.isEmpty else {
            throw invalid("appName requires windowName")
        }
    }

    private func allowOnly(_ allowed: Set<String>) throws {
        let unknown = (container?.allKeys ?? []).map(\.stringValue).sorted().first { !allowed.contains($0) }
        if let unknown {
            throw invalid("unknown \(op.rawValue) param: \(unknown)")
        }
    }

    private func text(_ name: String) throws -> String? {
        let text = try value(String.self, name, "a non-empty string")
        if text?.isEmpty == true { throw invalid("\(name) must be a non-empty string") }
        return text
    }

    private func value<T: Decodable>(_ type: T.Type, _ name: String, _ expected: String) throws -> T? {
        guard let container, container.contains(ServeKey(name)) else { return nil }
        guard let value = try? container.decode(type, forKey: ServeKey(name)) else {
            throw invalid("\(name) must be \(expected)")
        }
        return value
    }

    private func invalid(_ message: String) -> ServeRejection {
        ServeRejection(id: id, code: "invalid_params", message: message)
    }
}

enum ServeLine: Equatable {
    case line(Data)
    case oversized

    static let oversizedRejection = ServeRejection(
        id: nil,
        code: "request_too_large",
        message: "request line exceeds \(ServeProtocol.maxRequestBytes) bytes"
    )
}

/// Splits a byte stream into lines while holding at most `maxBytes`. An overlong line is reported
/// once, as soon as it passes the limit, and discarded up to its newline. Blank lines are skipped.
struct ServeLineSplitter {
    let maxBytes: Int
    private var buffer = Data()
    private var discarding = false

    init(maxBytes: Int = ServeProtocol.maxRequestBytes) {
        self.maxBytes = maxBytes
    }

    mutating func feed(_ data: Data) -> [ServeLine] {
        var lines: [ServeLine] = []
        var cursor = data.startIndex
        while cursor < data.endIndex {
            let newline = data[cursor...].firstIndex(of: 0x0A)
            let segment = data[cursor..<(newline ?? data.endIndex)]
            if !discarding {
                if buffer.count + segment.count > maxBytes {
                    buffer = Data()
                    discarding = true
                    lines.append(.oversized)
                } else {
                    buffer.append(segment)
                }
            }
            guard let newline else { break }
            if let line = takeLine() { lines.append(line) }
            discarding = false
            cursor = data.index(after: newline)
        }
        return lines
    }

    /// The last line may arrive without a newline before EOF.
    mutating func finish() -> ServeLine? {
        takeLine()
    }

    private mutating func takeLine() -> ServeLine? {
        defer { buffer = Data() }
        let isBlank = buffer.allSatisfy { $0 == 0x20 || $0 == 0x09 || $0 == 0x0D }
        return isBlank ? nil : .line(buffer)
    }
}

/// The parts of a broker line the client checks before passing it on.
enum ServeBrokerLine: Decodable {
    case hello(String)
    case response(ServeID?)

    private struct Failure: Decodable {
        let code: String
        let message: String
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: ServeKey.self)
        switch try container.decode(String.self, forKey: ServeKey("type")) {
        case "hello":
            self = .hello(try container.decode(String.self, forKey: ServeKey("protocol")))
        case "response":
            // `id` must be present: null is an answer to a line without a usable id.
            let isNull = try container.decodeNil(forKey: ServeKey("id"))
            let id = isNull ? nil : try container.decode(ServeID.self, forKey: ServeKey("id"))
            if try container.decode(Bool.self, forKey: ServeKey("ok")) {
                _ = try container.nestedContainer(keyedBy: ServeKey.self, forKey: ServeKey("result"))
            } else {
                _ = try container.decode(Failure.self, forKey: ServeKey("error"))
            }
            self = .response(id)
        case let type:
            throw DecodingError.dataCorruptedError(
                forKey: ServeKey("type"), in: container, debugDescription: "unexpected type \(type)"
            )
        }
    }
}

// MARK: - Output lines

func serveErrorObject(_ error: Error) -> [String: Any] {
    if error is CancellationError {
        return ["code": "cancelled", "message": "request cancelled before it completed"]
    }
    var object = errorObject(error)
    object.removeValue(forKey: "type")
    return object
}

func serveFailureLine(id: ServeID?, error: [String: Any]) -> Data {
    serveResponseLine(["type": "response", "id": id?.jsonValue ?? NSNull(), "ok": false, "error": error], id: id)
}

func serveFailureLine(_ rejection: ServeRejection) -> Data {
    serveFailureLine(id: rejection.id, error: ["code": rejection.code, "message": rejection.message])
}

/// Connection-level failure: the last line of the stream, after which nothing is answered.
func serveFatalLine(code: String, message: String) -> Data {
    jsonLineData(["type": "fatal", "ok": false, "error": ["code": code, "message": message]])
}

func serveSuccessLine(id: ServeID, result: [String: Any]) -> Data {
    serveResponseLine(["type": "response", "id": id.jsonValue, "ok": true, "result": result], id: id)
}

private func serveResponseLine(_ object: [String: Any], id: ServeID?) -> Data {
    guard JSONSerialization.isValidJSONObject(object),
          var line = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else {
        return serveFailureLine(id: id, error: ["code": "unexpected_error", "message": "result could not be encoded as JSON"])
    }
    line.append(0x0A)
    guard line.count <= ServeProtocol.maxResponseBytes else {
        return serveFailureLine(id: id, error: [
            "code": "response_too_large",
            "message": "response exceeds \(ServeProtocol.maxResponseBytes) bytes"
        ])
    }
    return line
}
