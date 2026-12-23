import CryptoKit
import Darwin
import Foundation

enum BrokerConfig {
    static let protocolVersion = 1
    static let defaultAutoSpawnIdleTimeoutSeconds: Double = 10.0
    static let maxUnixSocketPathBytes = 103
    static let maxServerInboundFrameBytes = 16 * 1024 * 1024
    static let maxClientInboundFrameBytes = 64 * 1024 * 1024

    static func socketPath(
        explicit: String? = nil,
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> String {
        let named = [explicit, environment["CAPTURE_HELPER_TEST_SOCKET_PATH"], environment["CAPTURE_HELPER_SOCKET"]]
        if let path = named.compactMap({ $0 }).first(where: { !$0.isEmpty }) {
            guard !path.hasPrefix("/") else { return path }
            // Absolute: the lock names this path to clients in other working directories.
            // The real directory, because `..` parts would count towards the socket path limit.
            let directory = (path as NSString).deletingLastPathComponent
            let parent = OutputRoots.resolved(directory.isEmpty ? "." : directory)
                ?? FileManager.default.currentDirectoryPath + "/" + directory
            return (parent as NSString).appendingPathComponent((path as NSString).lastPathComponent)
        }
        if let testAccess = environment["CAPTURE_HELPER_TEST_ACCESS_PATH"], !testAccess.isEmpty {
            // Isolate tests that set CAPTURE_HELPER_TEST_ACCESS_PATH without setting a socket path.
            // Hash into /tmp so sun_path stays well under macOS's 104-byte sockaddr_un limit.
            let digest = SHA256.hash(data: Data(testAccess.utf8))
            let hex = digest.prefix(8).map { String(format: "%02x", $0) }.joined()
            return "/tmp/ch-\(getuid())-\(hex).sock"
        }
        return "/tmp/capture-helper-\(getuid()).sock"
    }

    static func autoSpawnIdleTimeout(
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> Double {
        if let raw = environment["CAPTURE_HELPER_IDLE_TIMEOUT"],
           let value = Double(raw),
           value >= 0 {
            return value
        }
        return defaultAutoSpawnIdleTimeoutSeconds
    }

    static func brokerDisabled(
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> Bool {
        guard let raw = environment["CAPTURE_HELPER_NO_BROKER"]?.lowercased() else {
            return false
        }
        return raw == "1" || raw == "true" || raw == "yes"
    }

    static func forwardedEnvironment(
        from environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> [String: String] {
        var result: [String: String] = [:]
        let allowExact: Set<String> = ["PATH", "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "TMPDIR", "DEVELOPER_DIR"]
        for (key, value) in environment {
            if allowExact.contains(key) || key.hasPrefix("CAPTURE_HELPER_") {
                result[key] = value
            }
        }
        return result
    }

    /// The environment of an auto-spawned broker. It serves every caller on the host, so it keeps
    /// nothing of the one that started it: no credentials, TMPDIR, PATH or output roots.
    static func daemonEnvironment(from environment: [String: String]) -> [String: String] {
        let host: Set<String> = [
            "HOME", "USER", "LOGNAME", "__CF_USER_TEXT_ENCODING", "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"
        ]
        let perCaller: Set<String> = [OutputRoots.environmentKey, "CAPTURE_HELPER_SOCKET"]
        return environment.filter { key, _ in
            host.contains(key) || (key.hasPrefix("CAPTURE_HELPER_") && !perCaller.contains(key))
        }
    }
}

enum BrokerFrameType: UInt8 {
    case request = 0x01
    case stdin = 0x02
    case stdinEOF = 0x03
    case signal = 0x04

    case stdout = 0x10
    case stderr = 0x11
    case exit = 0x12
    case hello = 0x13
}

struct BrokerHello: Codable {
    let protocolVersion: Int
    let brokerVersion: String
    let brokerPid: Int32
    let brokerStartedAtUnixSeconds: Int64?
    let activeSessionCount: Int?
    /// Framed stream protocol versions the broker can run; nil for brokers older than v2 support.
    let streamProtocolVersions: [Int]?
    /// `BuildInfo.capabilities` of the running broker; nil for brokers older than `serve_ndjson_v1`.
    let capabilities: [String]?

    init(
        protocolVersion: Int,
        brokerVersion: String,
        brokerPid: Int32,
        brokerStartedAtUnixSeconds: Int64? = nil,
        activeSessionCount: Int? = nil,
        streamProtocolVersions: [Int]? = nil,
        capabilities: [String]? = nil
    ) {
        self.capabilities = capabilities
        self.streamProtocolVersions = streamProtocolVersions
        self.protocolVersion = protocolVersion
        self.brokerVersion = brokerVersion
        self.brokerPid = brokerPid
        self.brokerStartedAtUnixSeconds = brokerStartedAtUnixSeconds
        self.activeSessionCount = activeSessionCount
    }
}

struct BrokerRuntimeInfo: Sendable {
    let pid: Int32
    let startedAtUnixSeconds: Int64
    let activeSessionCount: Int
    let socketPath: String
}

struct BrokerSessionRequest: Codable {
    let protocolVersion: Int
    let clientVersion: String
    let config: Config
    let cwd: String
    let executablePath: String
    let environment: [String: String]
}

struct BrokerFrame {
    let type: BrokerFrameType
    let payload: Data
}

enum BrokerWireError: Error, CustomStringConvertible {
    case eof
    case ioError(Int32)
    case invalidFrameType(UInt8)
    case frameTooLarge(Int)
    case socketPathTooLong(String)

    var description: String {
        switch self {
        case .eof:
            return "connection closed"
        case .ioError(let code):
            return String(cString: strerror(code))
        case .invalidFrameType(let raw):
            return "invalid broker frame type: \(raw)"
        case .frameTooLarge(let size):
            return "broker frame exceeds maximum size (\(size) bytes)"
        case .socketPathTooLong(let path):
            return "broker socket path exceeds \(BrokerConfig.maxUnixSocketPathBytes) bytes: \(path)"
        }
    }
}

enum BrokerWire {
    static func encodeFrame(type: BrokerFrameType, payload: Data = Data()) -> Data {
        var frame = Data(capacity: 5 + payload.count)
        frame.append(type.rawValue)
        let length = UInt32(payload.count)
        frame.append(UInt8((length >> 24) & 0xFF))
        frame.append(UInt8((length >> 16) & 0xFF))
        frame.append(UInt8((length >> 8) & 0xFF))
        frame.append(UInt8(length & 0xFF))
        frame.append(payload)
        return frame
    }

    static func encodeInt32Payload(_ value: Int32) -> Data {
        let bits = UInt32(bitPattern: value)
        return Data([
            UInt8((bits >> 24) & 0xFF),
            UInt8((bits >> 16) & 0xFF),
            UInt8((bits >> 8) & 0xFF),
            UInt8(bits & 0xFF)
        ])
    }

    static func decodeInt32Payload(_ data: Data) -> Int32? {
        guard data.count == 4 else { return nil }
        let bits = (UInt32(data[0]) << 24)
            | (UInt32(data[1]) << 16)
            | (UInt32(data[2]) << 8)
            | UInt32(data[3])
        return Int32(bitPattern: bits)
    }

    @discardableResult
    static func writeFrame(fd: Int32, type: BrokerFrameType, payload: Data = Data()) -> Bool {
        let frame = encodeFrame(type: type, payload: payload)
        return writeAllFD(fd, data: frame)
    }

    static func readFrame(
        fd: Int32,
        maxPayloadBytes: Int,
        deadline: DispatchTime? = nil
    ) throws -> BrokerFrame {
        let header = try readExact(fd: fd, count: 5, deadline: deadline)
        guard let type = BrokerFrameType(rawValue: header[0]) else {
            throw BrokerWireError.invalidFrameType(header[0])
        }
        let length = Int(
            (UInt32(header[1]) << 24)
            | (UInt32(header[2]) << 16)
            | (UInt32(header[3]) << 8)
            | UInt32(header[4])
        )
        guard length <= maxPayloadBytes else {
            throw BrokerWireError.frameTooLarge(length)
        }
        let payload = length > 0 ? try readExact(fd: fd, count: length, deadline: deadline) : Data()
        return BrokerFrame(type: type, payload: payload)
    }

    private static func readExact(fd: Int32, count: Int, deadline: DispatchTime? = nil) throws -> Data {
        var buffer = Data(count: count)
        var offset = 0
        try buffer.withUnsafeMutableBytes { raw in
            guard let base = raw.baseAddress else { return }
            let bytes = base.assumingMemoryBound(to: UInt8.self)
            while offset < count {
                if let deadline {
                    let now = DispatchTime.now().uptimeNanoseconds
                    guard now < deadline.uptimeNanoseconds else {
                        throw BrokerWireError.ioError(ETIMEDOUT)
                    }
                    let remainingSeconds = Double(deadline.uptimeNanoseconds - now) / 1_000_000_000.0
                    setReceiveTimeout(fd, seconds: max(0.001, remainingSeconds))
                }
                let n = Darwin.read(fd, bytes.advanced(by: offset), count - offset)
                if n > 0 {
                    offset += n
                } else if n == 0 {
                    throw BrokerWireError.eof
                } else {
                    if errno == EINTR { continue }
                    throw BrokerWireError.ioError(errno)
                }
            }
        }
        return buffer
    }

    static func makeUnixAddress(path: String) throws -> sockaddr_un {
        let utf8 = Array(path.utf8)
        guard utf8.count <= BrokerConfig.maxUnixSocketPathBytes else {
            throw BrokerWireError.socketPathTooLong(path)
        }
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        withUnsafeMutableBytes(of: &addr.sun_path) { raw in
            raw.initializeMemory(as: UInt8.self, repeating: 0)
            for (index, byte) in utf8.enumerated() {
                raw[index] = byte
            }
        }
        return addr
    }

    static func configureSocketFD(_ fd: Int32, sendTimeoutSeconds: Int? = nil) {
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
        var noSigPipe: Int32 = 1
        _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
        if let sendTimeoutSeconds {
            var tv = timeval(tv_sec: sendTimeoutSeconds, tv_usec: 0)
            _ = setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        }
    }

    static func setReceiveTimeout(_ fd: Int32, seconds: Double?) {
        var tv: timeval
        if let seconds, seconds > 0 {
            let whole = Int(seconds)
            let micros = Int32((seconds - Double(whole)) * 1_000_000)
            tv = timeval(tv_sec: whole, tv_usec: max(0, micros))
        } else {
            tv = timeval(tv_sec: 0, tv_usec: 0)
        }
        _ = setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
    }
}

enum CaptureLimits {
    static let minFps: Int32 = 1
    static let maxFps: Int32 = 240
    static let minSize: Int = 2
    static let maxSize: Int = 16_384

    static func validate(_ config: Config) throws {
        guard config.maxFps >= minFps && config.maxFps <= maxFps else {
            throw CaptureError.setupFailed("invalid --max-fps \(config.maxFps): must be between \(minFps) and \(maxFps)")
        }
        guard config.maxSize >= minSize && config.maxSize <= maxSize else {
            throw CaptureError.setupFailed("invalid --max-size \(config.maxSize): must be between \(minSize) and \(maxSize)")
        }
        if let duration = config.durationSeconds, (!duration.isFinite || duration <= 0) {
            throw CaptureError.setupFailed("invalid --duration \(duration): must be a finite positive number")
        }
    }
}
