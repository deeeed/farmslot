import ApplicationServices
import Foundation

enum DoctorCode {
    static let macOSSupported = "macos_supported"
    static let unsupportedMacOS = "unsupported_macos"
    static let nativeBinaryPresent = "native_binary_present"
    static let nativeBinaryMissing = "native_binary_missing"
    static let ffmpegPresent = "ffmpeg_present"
    static let ffmpegMissing = "ffmpeg_missing"
    static let screencapturePresent = "screencapture_present"
    static let screencaptureMissing = "screencapture_missing"
    static let windowEnumerationOk = "window_enumeration_ok"
    static let noCapturableWindows = "no_capturable_windows"
    static let screenRecordingDenied = "screen_recording_denied"
    static let windowServerUnavailable = "window_server_unavailable"
    static let windowEnumerationFailed = "window_enumeration_failed"
    static let accessibilityTrusted = "accessibility_trusted"
    /// Also the `untrustedReason` of a stream that could not crop for this reason.
    static let accessibilityNotTrusted = "accessibility_not_trusted"
}

struct DoctorCheck {
    let id: String
    let name: String
    let ok: Bool
    let code: String
    let required: Bool
    let message: String
    let value: Any?
    let details: [String: Any]

    func object() -> [String: Any] {
        var object: [String: Any] = [
            "id": id,
            "name": name,
            "ok": ok,
            "code": code,
            "required": required,
            "message": message
        ]
        if let value { object["value"] = value }
        if !details.isEmpty { object["details"] = details }
        return object
    }
}

func runDoctor(_ config: Config, session: SessionIO, brokerError: Error? = nil) async -> Int32 {
    let launcherEnv = session.isBrokerSession ? ProcessInfo.processInfo.environment : session.environment
    let permissionsResult = config.requestPermissions || config.openPermissions
        ? runPermissionsWorkflow(
            request: config.requestPermissions || config.openPermissions,
            openSettings: config.openPermissions,
            environment: launcherEnv,
            session: session
        )
        : nil
    let checks = await doctorChecks(config, session: session, brokerError: brokerError, launcherEnv: launcherEnv)
    let ok = checks.allSatisfy { $0.ok || !$0.required }
    var result: [String: Any] = [
        "type": "doctor",
        "ok": ok,
        "build": BuildInfo.object(),
        "checks": checks.map { $0.object() },
        "summary": doctorSummary(checks)
    ]
    if let brokerInfo = session.brokerInfo {
        let nowSeconds = Int64(Date().timeIntervalSince1970)
        result["broker"] = [
            "pid": Int(brokerInfo.pid),
            "startedAtUnixSeconds": brokerInfo.startedAtUnixSeconds,
            "ageSeconds": max(0, nowSeconds - brokerInfo.startedAtUnixSeconds),
            "activeSessionCount": brokerInfo.activeSessionCount,
            "socketPath": brokerInfo.socketPath
        ]
    }
    if let permissionsResult {
        result["permissions"] = permissionsResult.object()
    }

    if config.json {
        session.emitJSONObject(result)
    } else {
        session.writeString(ok ? "capture-helper doctor: OK\n" : "capture-helper doctor: FAILED\n")
        for check in checks {
            let status = check.ok ? "OK" : (check.required ? "FAIL" : "WARN")
            session.writeString("[\(status)] \(check.name) (\(check.code)) — \(check.message)\n")
        }
        if checks.contains(where: { $0.code == DoctorCode.screenRecordingDenied }) {
            let hint = launcherPermissionHint(environment: launcherEnv)
            if let target = hint["approvalTarget"] as? String {
                session.writeString("\nScreen Recording (screenshots + screen video) is granted to the launching app (\(target)), not to capture-helper itself — that is why the permission prompt names your terminal/IDE/SSH agent. It gates screen capture, not your microphone.\n")
            }
            session.writeString("To fix:\n")
            for line in screenRecordingRemediation() {
                session.writeString("  - \(line)\n")
            }
        }
        if checks.contains(where: { $0.code == DoctorCode.accessibilityNotTrusted }) {
            session.writeString("\nTo fix Accessibility (accessibility_not_trusted):\n")
            for line in accessibilityRemediation() {
                session.writeString("  - \(line)\n")
            }
        }
        if let permissionsResult {
            let status = permissionsResult.settingsOpened == true ? "opened" : "could not be opened"
            session.writeString("\nScreen Recording settings \(status). If another app is failing, enable that app in System Settings, not this terminal, then restart it.\n")
        }
    }

    return ok ? 0 : 1
}

func doctorChecks(
    _ config: Config,
    session: SessionIO,
    brokerError: Error? = nil,
    launcherEnv: [String: String]? = nil
) async -> [DoctorCheck] {
    let resolvedLauncherEnv = launcherEnv ?? (session.isBrokerSession ? ProcessInfo.processInfo.environment : session.environment)
    var checks: [DoctorCheck] = []
    let osVersion = ProcessInfo.processInfo.operatingSystemVersion
    let macOSOk = osVersion.majorVersion >= 13
    checks.append(DoctorCheck(
        id: "macos",
        name: "macOS version",
        ok: macOSOk,
        code: macOSOk ? DoctorCode.macOSSupported : DoctorCode.unsupportedMacOS,
        required: true,
        message: macOSOk ? "macOS version supports ScreenCaptureKit" : "macOS 13.0 or newer is required",
        value: BuildInfo.osVersion,
        details: ["minimum": "13.0"]
    ))

    let binaryPath = session.executablePath
    let binaryOk = FileManager.default.isExecutableFile(atPath: binaryPath)
    checks.append(DoctorCheck(
        id: "native_binary",
        name: "native binary",
        ok: binaryOk,
        code: binaryOk ? DoctorCode.nativeBinaryPresent : DoctorCode.nativeBinaryMissing,
        required: true,
        message: binaryOk ? "native binary is executable" : "native binary is not executable",
        value: binaryPath,
        details: [:]
    ))

    let ffmpeg = findExecutable(config.ffmpegPath ?? "ffmpeg", environment: session.environment, cwd: session.cwd)
    checks.append(DoctorCheck(
        id: "ffmpeg",
        name: "ffmpeg",
        ok: ffmpeg != nil,
        code: ffmpeg != nil ? DoctorCode.ffmpegPresent : DoctorCode.ffmpegMissing,
        required: false,
        message: ffmpeg == nil ? "ffmpeg is optional; native record mode does not require it" : "ffmpeg is available for external workflows",
        value: ffmpeg ?? "not found",
        details: [:]
    ))

    let screencapture = findExecutable("/usr/sbin/screencapture", environment: session.environment, cwd: session.cwd)
    checks.append(DoctorCheck(
        id: "screencapture",
        name: "screencapture",
        ok: screencapture != nil,
        code: screencapture != nil ? DoctorCode.screencapturePresent : DoctorCode.screencaptureMissing,
        required: true,
        message: screencapture == nil ? "/usr/sbin/screencapture is required for snapshot mode" : "screencapture is available for snapshot mode",
        value: screencapture ?? "not found",
        details: [:]
    ))

    checks.append(accessibilityCheck(trusted: AXIsProcessTrusted()))

    if let brokerError {
        let classification = classifyWindowEnumerationError(brokerError)
        checks.append(DoctorCheck(
            id: "window_enumeration",
            name: "window enumeration (listing only)",
            ok: false,
            code: classification.code,
            required: true,
            message: classification.message,
            value: nil,
            details: screenRecordingDetails(error: brokerError, code: classification.code, environment: resolvedLauncherEnv)
        ))
    } else {
        checks.append(await windowEnumerationCheck(session: session, launcherEnv: resolvedLauncherEnv))
    }
    return checks
}

/// Not required: only a Simulator content crop reads the Accessibility tree. Recording, snapshots
/// and whole-window streams work without it.
func accessibilityCheck(trusted: Bool) -> DoctorCheck {
    DoctorCheck(
        id: "accessibility",
        name: "accessibility",
        ok: trusted,
        code: trusted ? DoctorCode.accessibilityTrusted : DoctorCode.accessibilityNotTrusted,
        required: false,
        message: trusted
            ? "Accessibility is granted; Simulator windows can be cropped to the device screen"
            : "Accessibility is not granted: Simulator windows stream uncropped with geometryTrusted:false, so input cannot be mapped to them",
        value: trusted,
        details: trusted ? [:] : ["remediation": accessibilityRemediation()]
    )
}

func windowEnumerationCheck(session: SessionIO, launcherEnv: [String: String]? = nil) async -> DoctorCheck {
    let resolvedLauncherEnv = launcherEnv ?? (session.isBrokerSession ? ProcessInfo.processInfo.environment : session.environment)
    do {
        if !session.isBrokerSession {
            try CaptureAccess.acquire(
                marker: CaptureAccess.directMarker(command: session.config.command),
                environment: session.environment
            )
        }
        let windows = try await allWindowObjects(session: session)
        let capturable = windows.filter { window in
            let width = window["width"] as? Int ?? 0
            let height = window["height"] as? Int ?? 0
            let layer = window["layer"] as? Int ?? Int.max
            let ratio = Double(width) / Double(max(height, 1))
            return width > 100 && height > 100 && layer == 0 && ratio < 10
        }
        let ok = !capturable.isEmpty
        return DoctorCheck(
            id: "window_enumeration",
            name: "window enumeration (listing only)",
            ok: ok,
            code: ok ? DoctorCode.windowEnumerationOk : DoctorCode.noCapturableWindows,
            required: true,
            message: ok ? "ScreenCaptureKit can list capturable windows; this does not check that any window shows live content" : "ScreenCaptureKit worked, but no capturable application windows were found",
            value: windows.count,
            details: [
                "windowCount": windows.count,
                "capturableWindowCount": capturable.count,
                "onScreenWindowCount": windows.filter { ($0["onScreen"] as? Bool) == true }.count
            ]
        )
    } catch {
        let classification = classifyWindowEnumerationError(error)
        return DoctorCheck(
            id: "window_enumeration",
            name: "window enumeration (listing only)",
            ok: false,
            code: classification.code,
            required: true,
            message: classification.message,
            value: nil,
            details: screenRecordingDetails(error: error, code: classification.code, environment: resolvedLauncherEnv)
        )
    }
}

func screenRecordingDetails(
    error: Error,
    code: String,
    environment: [String: String] = ProcessInfo.processInfo.environment
) -> [String: Any] {
    var details: [String: Any] = ["error": "\(error)"]
    if code == DoctorCode.screenRecordingDenied {
        details["launcher"] = launcherPermissionHint(environment: environment)
        details["remediation"] = screenRecordingRemediation()
    }
    return details
}

func classifyWindowEnumerationError(_ error: Error) -> (code: String, message: String) {
    if let captureError = error as? CaptureError {
        return (captureError.code, captureError.description)
    }
    if isScreenRecordingDeniedError(error) {
        return (DoctorCode.screenRecordingDenied, screenRecordingDeniedMessage())
    }
    let text = "\(error)".lowercased()
    if text.contains("windowserver") || text.contains("window server") || text.contains("connection invalid") || text.contains("not connected") {
        return (DoctorCode.windowServerUnavailable, "WindowServer / GUI session appears unavailable")
    }
    return (DoctorCode.windowEnumerationFailed, "ScreenCaptureKit window enumeration failed")
}

func doctorSummary(_ checks: [DoctorCheck]) -> [String: Any] {
    let requiredFailures = checks.filter { !$0.ok && $0.required }
    let optionalFailures = checks.filter { !$0.ok && !$0.required }
    return [
        "requiredFailureCount": requiredFailures.count,
        "optionalFailureCount": optionalFailures.count,
        "requiredFailureCodes": requiredFailures.map(\.code),
        "optionalFailureCodes": optionalFailures.map(\.code)
    ]
}

func findExecutable(
    _ nameOrPath: String,
    environment: [String: String] = ProcessInfo.processInfo.environment,
    cwd: String? = nil
) -> String? {
    if nameOrPath.contains("/") {
        let resolved: String
        if nameOrPath.hasPrefix("/") {
            resolved = nameOrPath
        } else if let cwd {
            resolved = URL(fileURLWithPath: nameOrPath, relativeTo: URL(fileURLWithPath: cwd, isDirectory: true)).standardizedFileURL.path
        } else {
            resolved = nameOrPath
        }
        return FileManager.default.isExecutableFile(atPath: resolved) ? resolved : nil
    }
    let paths = (environment["PATH"] ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin").split(separator: ":").map(String.init)
    for path in paths {
        let candidate = URL(fileURLWithPath: path).appendingPathComponent(nameOrPath).path
        if FileManager.default.isExecutableFile(atPath: candidate) {
            return candidate
        }
    }
    return nil
}
