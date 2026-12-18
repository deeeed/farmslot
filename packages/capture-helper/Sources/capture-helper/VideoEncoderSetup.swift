import CoreMedia
import Foundation
import VideoToolbox

enum H264Profile: String, CaseIterable, Equatable {
    case high
    case main
    case baseline

    /// Preferred order: High first, then Main, then Baseline.
    static let preferenceOrder: [H264Profile] = [.high, .main, .baseline]

    var profileLevel: CFString {
        switch self {
        case .high: return kVTProfileLevel_H264_High_AutoLevel
        case .main: return kVTProfileLevel_H264_Main_AutoLevel
        case .baseline: return kVTProfileLevel_H264_Baseline_AutoLevel
        }
    }
}

struct EncoderSettings: Equatable {
    var width: Int
    var height: Int
    var fps: Int32
    var bitrate: Int
    var keyFrameIntervalSeconds: Int
}

/// Effective encoder configuration reported in `added` / `reconfigured`.
struct EncoderInfo: Equatable {
    var profile: H264Profile
    var lowLatencyRc: Bool
    var hwAccelerated: Bool

    var eventFields: [String: Any] {
        ["codec": "h264", "profile": profile.rawValue, "lowLatencyRc": lowLatencyRc, "hwAccelerated": hwAccelerated]
    }
}

/// Walks the profile preference order and returns the first profile the encoder accepts.
func selectH264Profile(
    order: [H264Profile] = H264Profile.preferenceOrder,
    trySet: (H264Profile) -> OSStatus
) -> (profile: H264Profile?, rejected: [(H264Profile, OSStatus)]) {
    var rejected: [(H264Profile, OSStatus)] = []
    for profile in order {
        let status = trySet(profile)
        if status == noErr {
            return (profile, rejected)
        }
        rejected.append((profile, status))
    }
    return (nil, rejected)
}

/// One encoder creation attempt. Hardware + low-latency rate control first, then a plain
/// session (VideoToolbox still picks hardware when available; reported from the session).
struct EncoderAttempt: Equatable {
    var requireHardware: Bool
    var lowLatencyRateControl: Bool

    static let preferenceOrder: [EncoderAttempt] = [
        EncoderAttempt(requireHardware: true, lowLatencyRateControl: true),
        EncoderAttempt(requireHardware: false, lowLatencyRateControl: false)
    ]

    var specification: CFDictionary? {
        guard requireHardware || lowLatencyRateControl else { return nil }
        var spec: [CFString: Any] = [:]
        if requireHardware {
            spec[kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder] = true
            spec[kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder] = true
        }
        if lowLatencyRateControl {
            spec[kVTVideoEncoderSpecification_EnableLowLatencyRateControl] = true
        }
        return spec as CFDictionary
    }
}

/// Creates a configured H.264 session. Every `VTSessionSetProperty` status is checked:
/// required-property failures throw (and move on to the next attempt), optional ones warn.
func makeCompressionSession(
    _ settings: EncoderSettings,
    warn: (String) -> Void
) throws -> (session: VTCompressionSession, info: EncoderInfo) {
    var lastError: Error = CaptureError.encoderSetupFailed("no encoder attempt was made")
    for attempt in EncoderAttempt.preferenceOrder {
        var created: VTCompressionSession?
        let status = VTCompressionSessionCreate(
            allocator: nil,
            width: Int32(settings.width),
            height: Int32(settings.height),
            codecType: kCMVideoCodecType_H264,
            encoderSpecification: attempt.specification,
            imageBufferAttributes: nil,
            compressedDataAllocator: nil,
            outputCallback: nil,
            refcon: nil,
            compressionSessionOut: &created
        )
        guard status == noErr, let session = created else {
            lastError = CaptureError.encoderSetupFailed(
                "VTCompressionSessionCreate failed (hardware=\(attempt.requireHardware), lowLatencyRc=\(attempt.lowLatencyRateControl)): \(status)"
            )
            warn("\(lastError)")
            continue
        }
        do {
            let profile = try configureCompressionSession(session, settings: settings, lowLatencyRc: attempt.lowLatencyRateControl, warn: warn)
            let info = EncoderInfo(
                profile: profile,
                lowLatencyRc: attempt.lowLatencyRateControl,
                hwAccelerated: sessionUsesHardware(session) ?? attempt.requireHardware
            )
            return (session, info)
        } catch {
            VTCompressionSessionInvalidate(session)
            lastError = error
            warn("encoder attempt (hardware=\(attempt.requireHardware), lowLatencyRc=\(attempt.lowLatencyRateControl)) failed: \(error)")
        }
    }
    throw lastError
}

private func configureCompressionSession(
    _ session: VTCompressionSession,
    settings: EncoderSettings,
    lowLatencyRc: Bool,
    warn: (String) -> Void
) throws -> H264Profile {
    func required(_ key: CFString, _ value: CFTypeRef, _ name: String) throws {
        let status = VTSessionSetProperty(session, key: key, value: value)
        guard status == noErr else {
            throw CaptureError.encoderSetupFailed("VTSessionSetProperty(\(name)) failed: \(status)")
        }
    }
    func optional(_ key: CFString, _ value: CFTypeRef, _ name: String) {
        let status = VTSessionSetProperty(session, key: key, value: value)
        if status != noErr {
            warn("optional VTSessionSetProperty(\(name)) failed: \(status) (lowLatencyRc=\(lowLatencyRc))")
        }
    }

    let fps = max(Int32(1), settings.fps)
    try required(kVTCompressionPropertyKey_RealTime, kCFBooleanTrue, "RealTime")
    try required(kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse, "AllowFrameReordering")

    let selection = selectH264Profile { profile in
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ProfileLevel, value: profile.profileLevel)
    }
    for (profile, status) in selection.rejected {
        warn("H.264 profile \(profile.rawValue) rejected: \(status)")
    }
    guard let profile = selection.profile else {
        throw CaptureError.encoderSetupFailed("no H.264 profile (high/main/baseline) accepted by the encoder")
    }

    try required(kVTCompressionPropertyKey_ExpectedFrameRate, fps as CFNumber, "ExpectedFrameRate")
    try required(kVTCompressionPropertyKey_AverageBitRate, settings.bitrate as CFNumber, "AverageBitRate")
    let bytesPerSecond = settings.bitrate * 3 / 16
    optional(kVTCompressionPropertyKey_DataRateLimits, [bytesPerSecond as CFNumber, 1 as CFNumber] as CFArray, "DataRateLimits")
    let interval = max(1, settings.keyFrameIntervalSeconds)
    try required(kVTCompressionPropertyKey_MaxKeyFrameInterval, (Int(fps) * interval) as CFNumber, "MaxKeyFrameInterval")
    try required(kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, Double(interval) as CFNumber, "MaxKeyFrameIntervalDuration")

    let prepare = VTCompressionSessionPrepareToEncodeFrames(session)
    guard prepare == noErr else {
        throw CaptureError.encoderSetupFailed("VTCompressionSessionPrepareToEncodeFrames failed: \(prepare)")
    }
    return profile
}

private func sessionUsesHardware(_ session: VTCompressionSession) -> Bool? {
    var value: CFTypeRef?
    let status = withUnsafeMutablePointer(to: &value) { pointer in
        VTSessionCopyProperty(
            session,
            key: kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder,
            allocator: nil,
            valueOut: pointer
        )
    }
    guard status == noErr, let number = value as? NSNumber else { return nil }
    return number.boolValue
}
