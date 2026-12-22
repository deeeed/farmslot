#if DEBUG
import Foundation

/// Test hook: `CAPTURE_HELPER_TEST_WINDOWS_FILE` names a JSON array of window objects that replaces
/// ScreenCaptureKit enumeration. It is read again for every request, so a cached answer is visible.
func simulatedWindowObjects(environment: [String: String]) throws -> [[String: Any]]? {
    guard let path = environment["CAPTURE_HELPER_TEST_WINDOWS_FILE"] else { return nil }
    let data = try Data(contentsOf: URL(fileURLWithPath: path))
    return try JSONSerialization.jsonObject(with: data) as? [[String: Any]] ?? []
}

func simulatedResolution(
    _ config: Config,
    environment: [String: String]
) throws -> (selector: String, selected: [String: Any], candidates: [[String: Any]])? {
    guard let windows = try simulatedWindowObjects(environment: environment) else { return nil }
    let selector = config.initialWindowId != nil ? "window-id" : config.initialPid != nil ? "pid" : "window-name"
    let candidates = windows.filter { window in
        if let id = config.initialWindowId { return window["id"] as? Int == Int(id) }
        if let pid = config.initialPid { return window["pid"] as? Int == Int(pid) }
        return config.initialNames.contains { (window["title"] as? String ?? "").contains($0) }
    }
    guard let selected = candidates.first else {
        throw CaptureError.windowNotFound("no simulated window matches")
    }
    return (selector, selected, candidates)
}
#endif
