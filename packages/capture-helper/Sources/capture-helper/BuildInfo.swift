import Foundation

enum BuildInfo {
    static let name = "@farmslot/capture-helper"
    static let binaryName = "capture-helper"
    static let version = "2.1.0"
    static let capabilities = ["record_session_snapshot", "record_session_timing_v1", "parallel_sessions_v1", ServeProtocol.capability, OutputRoots.capability]

    static var architecture: String {
        #if arch(arm64)
        return "arm64"
        #elseif arch(x86_64)
        return "x86_64"
        #else
        return "unknown"
        #endif
    }

    static var osVersion: String {
        let v = ProcessInfo.processInfo.operatingSystemVersion
        return "\(v.majorVersion).\(v.minorVersion).\(v.patchVersion)"
    }

    static func object() -> [String: Any] {
        [
            "name": name,
            "binary": binaryName,
            "version": version,
            "capabilities": capabilities,
            "architecture": architecture,
            "os": "macOS",
            "osVersion": osVersion
        ]
    }
}

func printVersion(json: Bool, session: SessionIO? = nil) {
    if json {
        if let session {
            session.emitJSONObject(BuildInfo.object())
        } else {
            emitJSONObject(BuildInfo.object())
        }
    } else {
        if let session {
            session.writeString("\(BuildInfo.binaryName) \(BuildInfo.version)\n")
        } else {
            writeString("\(BuildInfo.binaryName) \(BuildInfo.version)\n")
        }
    }
}
