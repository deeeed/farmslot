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

/// The Xcode app that owns a simulator window.
enum SimulatorViewer: String {
    case simulator = "com.apple.iphonesimulator"
    /// Xcode 27+ replaces Simulator.app with DeviceHub.app.
    case deviceHub = "com.apple.dt.Devices"
}

/// One Accessibility element below a simulator window, with its frame relative to the window.
struct ContentCandidate: Equatable {
    var rect: CGRect
    var subrole: String = ""
    /// Labelled as the simulator display.
    var named = false
}

/// Device Hub marks the device screen, without bezel or toolbars, with this AX subrole.
/// Everything below it belongs to the running iOS app.
private let deviceHubScreenSubrole = "iOSContentGroup"

/// Picks the device screen among a window's Accessibility elements, or nil when none is trusted.
func selectContentRect(
    _ candidates: [ContentCandidate],
    viewer: SimulatorViewer,
    windowSize: CGSize,
    expectedAspect: Double?
) -> CGRect? {
    candidates
        .filter { viewer == .simulator || $0.subrole == deviceHubScreenSubrole }
        .filter { $0.rect.width < windowSize.width || $0.rect.height < windowSize.height }
        .filter { isContentRectTrusted(contentPoints: $0.rect, windowSize: windowSize, expectedAspect: expectedAspect) }
        // Prefer elements that identify as the simulator display, then the largest plausible one.
        .sorted { a, b in
            if a.named != b.named { return a.named }
            return a.rect.width * a.rect.height > b.rect.width * b.rect.height
        }
        .first?.rect
}

/// The trusted device screen among a window's Accessibility elements, or why there is none.
func resolveContent(
    _ candidates: [ContentCandidate],
    viewer: SimulatorViewer,
    windowSize: CGSize,
    expectedAspect: Double?
) -> ContentLocateResult {
    if let content = selectContentRect(candidates, viewer: viewer, windowSize: windowSize, expectedAspect: expectedAspect) {
        return .located(content)
    }
    // Device Hub shows no screen group while a device is shut down or still connecting.
    if viewer == .deviceHub, !candidates.contains(where: { $0.subrole == deviceHubScreenSubrole }) {
        return .untrusted("device_screen_not_found")
    }
    return .untrusted("content_aspect_mismatch")
}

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

/// Whether a viewer window title is this device's: "<name>" or "<name> – iOS 26.5". Any other
/// text after the name belongs to another device ("mm-10" or "mm-1 – Clone" for "mm-1").
func isWindowTitle(_ title: String, ofDevice name: String) -> Bool {
    guard title.hasPrefix(name) else { return false }
    let suffix = title.dropFirst(name.count)
    return suffix.isEmpty || suffix.range(of: "^ [–—-] (iOS|iPadOS|tvOS|watchOS|visionOS) [0-9.]+$", options: .regularExpression) != nil
}

/// Locates the Simulator device screen inside a captured Simulator.app or DeviceHub.app window through the
/// Accessibility hierarchy. Every ambiguity returns `.untrusted` (fail closed).
func locateSimulatorContent(
    windowID: CGWindowID,
    pid: pid_t,
    bundleIdentifier: String?,
    windowFrame: CGRect,
    device: SimulatorDeviceInfo?
) -> ContentLocateResult {
    guard let viewer = bundleIdentifier.flatMap(SimulatorViewer.init(rawValue:)) else { return .untrusted("not_simulator_window") }
    guard AXIsProcessTrusted() else { return .untrusted(DoctorCode.accessibilityNotTrusted) }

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
        guard isWindowTitle(title, ofDevice: device.name) else { return .untrusted("udid_window_mismatch") }
        let sameName = windows.filter { isWindowTitle(axAttribute($0, kAXTitleAttribute) ?? "", ofDevice: device.name) }
        guard sameName.count == 1 else { return .untrusted("ambiguous_simulator_window") }
    }

    guard let axFrame = axFrame(axWindow),
          abs(axFrame.minX - windowFrame.minX) <= 2, abs(axFrame.minY - windowFrame.minY) <= 2,
          abs(axFrame.width - windowFrame.width) <= 2, abs(axFrame.height - windowFrame.height) <= 2 else {
        return .untrusted("ax_frame_mismatch")
    }

    let candidates = axDescendants(axWindow, windowOrigin: axFrame.origin, maxDepth: 8, maxNodes: 300)
    return resolveContent(candidates, viewer: viewer, windowSize: axFrame.size, expectedAspect: device?.screenAspect)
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

private func axDescendants(_ root: AXUIElement, windowOrigin: CGPoint, maxDepth: Int, maxNodes: Int) -> [ContentCandidate] {
    var result: [ContentCandidate] = []
    var queue: [(AXUIElement, Int)] = [(root, 0)]
    var visited = 0
    while !queue.isEmpty, visited < maxNodes {
        let (element, depth) = queue.removeFirst()
        visited += 1
        if depth > 0 {
            let role: String = axAttribute(element, kAXRoleAttribute) ?? ""
            if chromeRoles.contains(role) { continue }
            let subrole: String = axAttribute(element, kAXSubroleAttribute) ?? ""
            if let frame = axFrame(element) {
                let labels = [kAXIdentifierAttribute, kAXDescriptionAttribute, kAXRoleDescriptionAttribute, kAXTitleAttribute]
                    .compactMap { axAttribute(element, $0) as String? }
                    .joined(separator: " ")
                    .lowercased()
                let named = labels.contains("simulatorview") || labels.contains("simulator display") || labels.contains("device screen")
                result.append(ContentCandidate(rect: frame.offsetBy(dx: -windowOrigin.x, dy: -windowOrigin.y), subrole: subrole, named: named))
            }
            if subrole == deviceHubScreenSubrole { continue }
        }
        if depth < maxDepth, let children: [AXUIElement] = axAttribute(element, kAXChildrenAttribute) {
            queue.append(contentsOf: children.map { ($0, depth + 1) })
        }
    }
    return result
}
