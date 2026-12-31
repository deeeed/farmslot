import Foundation

/// Node-visible framed stream protocol versions (`capture-helper stream --framed --protocol-version N`).
/// Independent of the broker socket protocol (`BrokerConfig.protocolVersion`).
enum StreamProtocol {
    static let v1 = 1
    static let v2 = 2
    static let supportedVersions: [Int] = [v1, v2]
    static let v2Capabilities = ["per-window-config", "idr", "nv12", "crop-roi", "static-reencode", "framed-v2"]

    static func helloObject() -> [String: Any] {
        ["type": "hello", "protocolVersion": v2, "capabilities": v2Capabilities]
    }
}

struct FrameFlags: OptionSet, Equatable {
    let rawValue: UInt8
    static let keyframe = FrameFlags(rawValue: 1 << 0)
    static let discontinuity = FrameFlags(rawValue: 1 << 1)
    static let geometryTrusted = FrameFlags(rawValue: 1 << 2)
}

/// Framed stdout headers. Both versions keep `flags` at byte 4 so the stdout queue can
/// mark a discontinuity on an already-encoded frame.
enum FramedHeader {
    static let v1Length = 6
    static let v2Length = 18
    static let flagsOffset = 4

    /// `[payloadLen:u32BE][flags:u8][windowIndex:u8]`
    static func v1(payloadLength: Int, keyframe: Bool, windowIndex: UInt8) -> Data {
        var header = Data(capacity: v1Length)
        appendBE(&header, UInt64(UInt32(truncatingIfNeeded: payloadLength)), bytes: 4)
        header.append(keyframe ? 1 : 0)
        header.append(windowIndex)
        return header
    }

    /// `[payloadLen:u32BE][flags:u8][windowIndex:u8][captureGen:u16BE][geomGen:u16BE][capturePtsUs:u64BE]`
    static func v2(
        payloadLength: Int,
        flags: FrameFlags,
        windowIndex: UInt8,
        captureGen: UInt16,
        geomGen: UInt16,
        capturePtsUs: UInt64
    ) -> Data {
        var header = Data(capacity: v2Length)
        appendBE(&header, UInt64(UInt32(truncatingIfNeeded: payloadLength)), bytes: 4)
        header.append(flags.rawValue)
        header.append(windowIndex)
        appendBE(&header, UInt64(captureGen), bytes: 2)
        appendBE(&header, UInt64(geomGen), bytes: 2)
        appendBE(&header, capturePtsUs, bytes: 8)
        return header
    }

    private static func appendBE(_ data: inout Data, _ value: UInt64, bytes: Int) {
        for shift in stride(from: (bytes - 1) * 8, through: 0, by: -8) {
            data.append(UInt8(truncatingIfNeeded: value >> UInt64(shift)))
        }
    }
}

enum CropMode: String, Codable, Equatable {
    case content
    case none
}

/// Per-window capture quality requested by the node.
struct StreamQuality: Equatable {
    static let fpsRange: ClosedRange<Int> = 1...60
    static let sizeRange: ClosedRange<Int> = 64...4096
    static let bitrateRange: ClosedRange<Int> = 50_000...100_000_000

    var fps: Int32
    var size: Int
    var bitrate: Int
}

enum TargetSelector: Equatable {
    case pid(Int32)
    case windowId(UInt32)
    case title(String, appName: String?)
}

struct V2AddCommand: Equatable {
    var targetId: String
    var generation: UInt16
    var quality: StreamQuality
    var cropMode: CropMode
    var select: TargetSelector
    var udid: String?
}

enum V2Command: Equatable {
    case add(V2AddCommand)
    case reconfigure(index: UInt8, generation: UInt16, quality: StreamQuality)
    case idr(index: UInt8, generation: UInt16)
    case remove(index: UInt8, generation: UInt16)
    case quit
}

/// A v2 stdin line that could not be turned into a command. Carries whatever identifying
/// fields were readable so the rejection event can be correlated by the node.
struct V2CommandError: Error, Equatable {
    var cmd: String?
    var targetId: String?
    var index: Int?
    var generation: Int?
    var message: String
}

enum SlotCommandCheck: Equatable {
    case ok
    case noSlot
    case staleGeneration

    var rejectionReason: String? {
        switch self {
        case .ok: return nil
        case .noSlot: return "no_slot"
        case .staleGeneration: return "stale_generation"
        }
    }
}

/// Generation-checked slot addressing: a command for an index only applies to the slot
/// whose `add` generation matches, so a stale command never touches a successor slot.
func checkSlotCommand(currentGeneration: UInt16?, requested: UInt16) -> SlotCommandCheck {
    guard let currentGeneration else { return .noSlot }
    return currentGeneration == requested ? .ok : .staleGeneration
}

func parseV2Command(_ line: String) -> Result<V2Command, V2CommandError> {
    guard let data = line.data(using: .utf8),
          let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
        return .failure(V2CommandError(message: "expected one JSON object per line"))
    }
    guard let cmd = object["cmd"] as? String else {
        return .failure(V2CommandError(message: "missing string field 'cmd'"))
    }
    var context = V2CommandError(cmd: cmd, message: "")
    context.targetId = object["targetId"] as? String
    context.index = jsonInteger(object["index"])
    context.generation = jsonInteger(object["generation"])

    func fail(_ message: String) -> Result<V2Command, V2CommandError> {
        var error = context
        error.message = message
        return .failure(error)
    }

    switch cmd {
    case "quit":
        return .success(.quit)
    case "add":
        guard let targetId = context.targetId, !targetId.isEmpty else { return fail("add requires a non-empty string targetId") }
        guard let generation = u16(context.generation) else { return fail("generation must be an integer in 0...65535") }
        let quality: StreamQuality
        switch parseQuality(object) {
        case .success(let parsed): quality = parsed
        case .failure(let message): return fail(message.text)
        }
        guard let rawCrop = object["cropMode"] as? String, let cropMode = CropMode(rawValue: rawCrop) else {
            return fail("cropMode must be \"content\" or \"none\"")
        }
        let select: TargetSelector
        switch parseSelector(object["select"]) {
        case .success(let parsed): select = parsed
        case .failure(let message): return fail(message.text)
        }
        var udid: String? = nil
        if let rawUdid = object["udid"], !(rawUdid is NSNull) {
            guard let value = rawUdid as? String, !value.isEmpty else { return fail("udid must be a non-empty string") }
            udid = value
        }
        return .success(.add(V2AddCommand(
            targetId: targetId,
            generation: generation,
            quality: quality,
            cropMode: cropMode,
            select: select,
            udid: udid
        )))
    case "reconfigure", "idr", "remove":
        guard let index = context.index, (0...255).contains(index) else { return fail("index must be an integer in 0...255") }
        guard let generation = u16(context.generation) else { return fail("generation must be an integer in 0...65535") }
        let slot = UInt8(index)
        if cmd == "idr" { return .success(.idr(index: slot, generation: generation)) }
        if cmd == "remove" { return .success(.remove(index: slot, generation: generation)) }
        switch parseQuality(object) {
        case .success(let quality): return .success(.reconfigure(index: slot, generation: generation, quality: quality))
        case .failure(let message): return fail(message.text)
        }
    default:
        return fail("unknown cmd '\(cmd)'")
    }
}

private struct ParseMessage: Error {
    let text: String
}

private func parseQuality(_ object: [String: Any]) -> Result<StreamQuality, ParseMessage> {
    guard let fps = jsonInteger(object["fps"]), StreamQuality.fpsRange.contains(fps) else {
        return .failure(ParseMessage(text: "fps must be an integer in \(StreamQuality.fpsRange)"))
    }
    guard let size = jsonInteger(object["size"]), StreamQuality.sizeRange.contains(size) else {
        return .failure(ParseMessage(text: "size must be an integer in \(StreamQuality.sizeRange)"))
    }
    guard let bitrate = jsonInteger(object["bitrate"]), StreamQuality.bitrateRange.contains(bitrate) else {
        return .failure(ParseMessage(text: "bitrate must be an integer in \(StreamQuality.bitrateRange)"))
    }
    return .success(StreamQuality(fps: Int32(fps), size: size, bitrate: bitrate))
}

private func parseSelector(_ raw: Any?) -> Result<TargetSelector, ParseMessage> {
    guard let select = raw as? [String: Any] else {
        return .failure(ParseMessage(text: "select must be an object"))
    }
    let hasPid = select["pid"] != nil
    let hasWindowId = select["windowId"] != nil
    let hasTitle = select["title"] != nil
    guard [hasPid, hasWindowId, hasTitle].filter({ $0 }).count == 1 else {
        return .failure(ParseMessage(text: "select must contain exactly one of pid, windowId, or title"))
    }
    if hasPid {
        guard select.count == 1, let pid = jsonInteger(select["pid"]), pid > 0, pid <= Int(Int32.max) else {
            return .failure(ParseMessage(text: "select.pid must be a positive integer"))
        }
        return .success(.pid(Int32(pid)))
    }
    if hasWindowId {
        guard select.count == 1, let id = jsonInteger(select["windowId"]), id >= 0, id <= Int(UInt32.max) else {
            return .failure(ParseMessage(text: "select.windowId must be an integer in 0...4294967295"))
        }
        return .success(.windowId(UInt32(id)))
    }
    guard let title = select["title"] as? String, !title.isEmpty else {
        return .failure(ParseMessage(text: "select.title must be a non-empty string"))
    }
    var appName: String? = nil
    if let rawApp = select["appName"], !(rawApp is NSNull) {
        guard let value = rawApp as? String, !value.isEmpty else {
            return .failure(ParseMessage(text: "select.appName must be a non-empty string"))
        }
        appName = value
    }
    let allowed: Set<String> = ["title", "appName"]
    guard Set(select.keys).isSubset(of: allowed) else {
        return .failure(ParseMessage(text: "select.title only allows an optional appName"))
    }
    return .success(.title(title, appName: appName))
}

/// Integral JSON number (rejects booleans, fractions and non-numbers).
private func jsonInteger(_ raw: Any?) -> Int? {
    guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    let value = number.doubleValue
    guard value.isFinite, value.rounded() == value, abs(value) < 9_007_199_254_740_992 else { return nil }
    return Int(value)
}

private func u16(_ value: Int?) -> UInt16? {
    guard let value, (0...Int(UInt16.max)).contains(value) else { return nil }
    return UInt16(value)
}
