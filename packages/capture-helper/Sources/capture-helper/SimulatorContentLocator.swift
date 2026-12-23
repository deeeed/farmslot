import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

/// Simulator device facts used to disambiguate windows and verify the located screen aspect.
struct SimulatorDeviceInfo: Equatable {
    var udid: String
    var name: String
    /// Device screen long/short aspect from the device type profile, when readable.
    var screenAspect: Double?
}

enum ContentLocateResult: Equatable {
    /// Device content rect in window points (top-left origin, relative to the window).
    case located(CGRect)
    /// Fail closed: stream the uncropped window with `geometryTrusted:false`.
    case untrusted(String)
}

private let simulatorBundleIdentifier = "com.apple.iphonesimulator"
private let axTimeoutSeconds: Float = 0.5

/// Reads the device name and screen aspect for a simulator UDID via `xcrun simctl` (off the hot path),
/// with the Xcode the session's caller selected.
func loadSimulatorDeviceInfo(udid: String, environment: [String: String]) -> SimulatorDeviceInfo? {
    guard let devices = runJSONCommand(["/usr/bin/xcrun", "simctl", "list", "devices", "-j"], developerDir: environment["DEVELOPER_DIR"]),
          let byRuntime = devices["devices"] as? [String: [[String: Any]]] else { return nil }
    guard let device = byRuntime.values.joined().first(where: { ($0["udid"] as? String) == udid }),
          let name = device["name"] as? String else { return nil }
    var aspect: Double? = nil
    if let typeId = device["deviceTypeIdentifier"] as? String,
       let types = runJSONCommand(["/usr/bin/xcrun", "simctl", "list", "devicetypes", "-j"], developerDir: environment["DEVELOPER_DIR"]),
       let list = types["devicetypes"] as? [[String: Any]],
       let bundlePath = list.first(where: { ($0["identifier"] as? String) == typeId })?["bundlePath"] as? String,
       let profile = NSDictionary(contentsOfFile: bundlePath + "/Contents/Resources/profile.plist"),
       let width = (profile["mainScreenWidth"] as? NSNumber)?.doubleValue,
       let height = (profile["mainScreenHeight"] as? NSNumber)?.doubleValue,
       width > 0, height > 0 {
        aspect = max(width, height) / min(width, height)
    }
    return SimulatorDeviceInfo(udid: udid, name: name, screenAspect: aspect)
}

private func runJSONCommand(_ argv: [String], developerDir: String?) -> [String: Any]? {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: argv[0])
    process.arguments = Array(argv.dropFirst())
    if let developerDir {
        process.environment = ProcessInfo.processInfo.environment.merging(["DEVELOPER_DIR": developerDir]) { $1 }
    }
    let out = Pipe()
    process.standardOutput = out
    process.standardError = FileHandle.nullDevice
    do {
        try process.run()
    } catch {
        // Missing Xcode tools: the caller fails closed with geometryTrusted:false.
        return nil
    }
    let data = out.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else { return nil }
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
}

/// Locates the Simulator device screen inside a captured Simulator.app window through the
/// Accessibility hierarchy. Every ambiguity returns `.untrusted` (fail closed).
func locateSimulatorContent(
    windowID: CGWindowID,
    pid: pid_t,
    bundleIdentifier: String?,
    windowFrame: CGRect,
    device: SimulatorDeviceInfo?
) -> ContentLocateResult {
    guard bundleIdentifier == simulatorBundleIdentifier else { return .untrusted("not_simulator_window") }
    guard AXIsProcessTrusted() else { return .untrusted("accessibility_not_trusted") }

    let app = AXUIElementCreateApplication(pid)
    _ = AXUIElementSetMessagingTimeout(app, axTimeoutSeconds)
    guard let windows: [AXUIElement] = axAttribute(app, kAXWindowsAttribute) else { return .untrusted("ax_windows_unavailable") }
    guard let axWindow = windows.first(where: { element in
        var id: CGWindowID = 0
        return accessibilityWindowID(element, &id) == .success && id == windowID
    }) else {
        return .untrusted("ax_window_not_found")
    }

    if let device {
        let title: String = axAttribute(axWindow, kAXTitleAttribute) ?? ""
        guard title.contains(device.name) else { return .untrusted("udid_window_mismatch") }
        let sameName = windows.filter { (axAttribute($0, kAXTitleAttribute) as String?)?.contains(device.name) == true }
        guard sameName.count == 1 else { return .untrusted("ambiguous_simulator_window") }
    }

    guard let axFrame = axFrame(axWindow),
          abs(axFrame.minX - windowFrame.minX) <= 2, abs(axFrame.minY - windowFrame.minY) <= 2,
          abs(axFrame.width - windowFrame.width) <= 2, abs(axFrame.height - windowFrame.height) <= 2 else {
        return .untrusted("ax_frame_mismatch")
    }

    let candidates = axDescendantFrames(axWindow, maxDepth: 8, maxNodes: 300)
        .map { (rect: $0.frame.offsetBy(dx: -axFrame.minX, dy: -axFrame.minY), named: $0.named) }
        .filter { $0.rect.width < axFrame.width || $0.rect.height < axFrame.height }
        .filter { isContentRectTrusted(contentPoints: $0.rect, windowSize: axFrame.size, expectedAspect: device?.screenAspect) }
    // Prefer elements that identify as the simulator display, then the largest plausible one.
    let best = candidates.sorted { a, b in
        if a.named != b.named { return a.named }
        return a.rect.width * a.rect.height > b.rect.width * b.rect.height
    }.first
    guard let best else { return .untrusted("content_aspect_mismatch") }
    return .located(best.rect)
}

private func axAttribute<T>(_ element: AXUIElement, _ name: String) -> T? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value as? T
}

private func axFrame(_ element: AXUIElement) -> CGRect? {
    guard let positionValue: AXValue = axAttribute(element, kAXPositionAttribute),
          let sizeValue: AXValue = axAttribute(element, kAXSizeAttribute) else { return nil }
    var origin = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(positionValue, .cgPoint, &origin), AXValueGetValue(sizeValue, .cgSize, &size) else { return nil }
    return CGRect(origin: origin, size: size)
}

private let chromeRoles: Set<String> = [
    kAXToolbarRole, kAXButtonRole, kAXMenuBarRole, kAXMenuRole, kAXMenuItemRole, kAXStaticTextRole, kAXScrollBarRole
]

private func axDescendantFrames(_ root: AXUIElement, maxDepth: Int, maxNodes: Int) -> [(frame: CGRect, named: Bool)] {
    var result: [(CGRect, Bool)] = []
    var queue: [(AXUIElement, Int)] = [(root, 0)]
    var visited = 0
    while !queue.isEmpty, visited < maxNodes {
        let (element, depth) = queue.removeFirst()
        visited += 1
        if depth > 0 {
            let role: String = axAttribute(element, kAXRoleAttribute) ?? ""
            if chromeRoles.contains(role) { continue }
            if let frame = axFrame(element) {
                let labels = [kAXIdentifierAttribute, kAXDescriptionAttribute, kAXRoleDescriptionAttribute, kAXTitleAttribute]
                    .compactMap { axAttribute(element, $0) as String? }
                    .joined(separator: " ")
                    .lowercased()
                let named = labels.contains("simulatorview") || labels.contains("simulator display") || labels.contains("device screen")
                result.append((frame, named))
            }
        }
        if depth < maxDepth, let children: [AXUIElement] = axAttribute(element, kAXChildrenAttribute) {
            queue.append(contentsOf: children.map { ($0, depth + 1) })
        }
    }
    return result
}
