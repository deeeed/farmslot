import ApplicationServices
import CoreGraphics
import Foundation

private let screenRecordingSettingsURL = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"

struct PermissionsResult {
    let grantedBefore: Bool
    let requestAttempted: Bool
    let requestGranted: Bool?
    let settingsOpenAttempted: Bool
    let settingsOpened: Bool?
    let grantedAfter: Bool
    /// Reported only: `grantedAfter` and the exit code stay about Screen Recording.
    let accessibilityTrusted: Bool
    let launcher: [String: Any]
    let remediation: [String]

    func object() -> [String: Any] {
        var object: [String: Any] = [
            "type": "permissions",
            "permission": "screen_recording",
            "grantedBefore": grantedBefore,
            "requestAttempted": requestAttempted,
            "settingsOpenAttempted": settingsOpenAttempted,
            "grantedAfter": grantedAfter,
            "accessibilityTrusted": accessibilityTrusted,
            "launcher": launcher,
            "remediation": remediation
        ]
        if !accessibilityTrusted {
            object["accessibilityCode"] = DoctorCode.accessibilityNotTrusted
            object["accessibilityRemediation"] = accessibilityRemediation()
        }
        if let requestGranted {
            object["requestGranted"] = requestGranted
        }
        if let settingsOpened {
            object["settingsOpened"] = settingsOpened
        }
        return object
    }
}

func runPermissionsCommand(_ config: Config) -> Never {
    let session = SessionIO.direct(config: config)
    let code = runPermissions(config, session: session)
    exit(code)
}

func runPermissions(_ config: Config, session: SessionIO) -> Int32 {
    let result = runPermissionsWorkflow(
        request: config.requestPermissions,
        openSettings: config.openPermissions,
        environment: session.environment,
        session: session
    )
    if config.json {
        session.emitJSONObject(result.object())
    } else {
        session.writeString(result.grantedAfter ? "Screen Recording permission: granted\n" : "Screen Recording permission: not granted\n")
        for line in result.remediation {
            session.writeString("- \(line)\n")
        }
        session.writeString(result.accessibilityTrusted ? "Accessibility permission: granted\n" : "Accessibility permission: not granted (\(DoctorCode.accessibilityNotTrusted))\n")
        for line in result.accessibilityTrusted ? [] : accessibilityRemediation() {
            session.writeString("- \(line)\n")
        }
    }
    return result.grantedAfter ? 0 : 1
}

func runPermissionsWorkflow(
    request: Bool,
    openSettings: Bool,
    environment: [String: String] = ProcessInfo.processInfo.environment,
    session: SessionIO? = nil
) -> PermissionsResult {
    let grantedBefore = CGPreflightScreenCaptureAccess()
    var requestGranted: Bool?
    var settingsOpened: Bool?

    if request && !grantedBefore {
        requestGranted = CGRequestScreenCaptureAccess()
    }

    if openSettings {
        settingsOpened = openScreenRecordingSettings(session: session)
    }

    return PermissionsResult(
        grantedBefore: grantedBefore,
        requestAttempted: request && !grantedBefore,
        requestGranted: requestGranted,
        settingsOpenAttempted: openSettings,
        settingsOpened: settingsOpened,
        grantedAfter: CGPreflightScreenCaptureAccess(),
        accessibilityTrusted: AXIsProcessTrusted(),
        launcher: launcherPermissionHint(environment: environment),
        remediation: screenRecordingRemediation()
    )
}

func openScreenRecordingSettings(session: SessionIO? = nil) -> Bool {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    process.arguments = [screenRecordingSettingsURL]
    do {
        try process.run()
        process.waitUntilExit()
        return process.terminationStatus == 0
    } catch {
        if let session {
            session.logErrorMessage(
                code: "open_permissions_failed",
                message: "failed to open Screen Recording settings: \(error)"
            )
        } else {
            logErrorMessage(
                code: "open_permissions_failed",
                message: "failed to open Screen Recording settings: \(error)"
            )
        }
        return false
    }
}

func launcherPermissionHint(
    environment: [String: String] = ProcessInfo.processInfo.environment
) -> [String: Any] {
    if environment["SSH_CONNECTION"] != nil || environment["SSH_CLIENT"] != nil || environment["SSH_TTY"] != nil {
        return [
            "kind": "ssh",
            "approvalTarget": "/usr/libexec/sshd-keygen-wrapper",
            "message": "SSH-launched capture usually needs Screen Recording approval for sshd-keygen-wrapper."
        ]
    }

    return [
        "kind": "local",
        "approvalTarget": "the terminal, IDE, or agent app that launched capture-helper",
        "message": "macOS grants Screen Recording permission to the launching GUI app."
    ]
}
