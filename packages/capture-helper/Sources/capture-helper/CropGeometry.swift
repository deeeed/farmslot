import CoreGraphics
import Foundation

/// Integer pixel rectangle with a top-left origin.
struct PixelRect: Equatable {
    var x: Int
    var y: Int
    var width: Int
    var height: Int
}

/// Output dimensions for a source scaled so its long edge is at most `maxLongEdge`
/// (never upscaled), even-aligned for H.264 4:2:0.
/// Integer math keeps the long edge exact (a float scale can truncate 1080 to 1078).
func scaledOutputDimensions(sourceWidth: Int, sourceHeight: Int, maxLongEdge: Int) -> (width: Int, height: Int) {
    let srcW = max(2, sourceWidth)
    let srcH = max(2, sourceHeight)
    let long = max(srcW, srcH)
    let short = min(srcW, srcH)
    let outLong = min(max(2, maxLongEdge), long)
    let outShort = (short * outLong + long / 2) / long
    let evenLong = max(2, outLong & ~1)
    let evenShort = max(2, outShort & ~1)
    return srcW >= srcH ? (evenLong, evenShort) : (evenShort, evenLong)
}

/// v1 sizing, kept bit-for-bit so v1 `added` dimensions do not change.
func legacyOutputDimensions(pointWidth: CGFloat, pointHeight: CGFloat, maxSize: Int) -> (width: Int, height: Int) {
    let srcW = max(2, Int(pointWidth))
    let srcH = max(2, Int(pointHeight))
    let scale = min(Double(maxSize) / Double(max(srcW, srcH)), 1.0)
    return (max(2, Int(Double(srcW) * scale) & ~1), max(2, Int(Double(srcH) * scale) & ~1))
}

/// Window size in backing pixels for a point frame and point->pixel scale.
func windowPixelSize(pointSize: CGSize, scale: CGFloat) -> (width: Int, height: Int) {
    let s = scale > 0 ? scale : 1
    return (max(2, Int((pointSize.width * s).rounded())), max(2, Int((pointSize.height * s).rounded())))
}

/// Converts a content rect in window points (top-left origin, relative to the window) to an
/// even-aligned pixel rect clamped inside the window's pixel bounds. Edges move inward so the
/// crop never includes pixels outside the content.
func contentPixelRect(contentPoints: CGRect, scale: CGFloat, windowPixelWidth: Int, windowPixelHeight: Int) -> PixelRect? {
    guard scale > 0, contentPoints.width > 0, contentPoints.height > 0 else { return nil }
    var minX = Int((contentPoints.minX * scale).rounded(.up))
    var minY = Int((contentPoints.minY * scale).rounded(.up))
    var maxX = Int((contentPoints.maxX * scale).rounded(.down))
    var maxY = Int((contentPoints.maxY * scale).rounded(.down))
    minX = max(0, minX + (minX & 1))
    minY = max(0, minY + (minY & 1))
    maxX = min(windowPixelWidth, maxX) & ~1
    maxY = min(windowPixelHeight, maxY) & ~1
    guard maxX - minX >= 2, maxY - minY >= 2 else { return nil }
    return PixelRect(x: minX, y: minY, width: maxX - minX, height: maxY - minY)
}

/// Fail-closed trust check for a located content rect (window-relative points).
/// - The rect must lie inside the window (1 pt tolerance) and be reasonably large.
/// - With a known device screen aspect (long/short), the rect must match within `tolerance` (2%).
/// - Without one, the rect must have a phone/tablet-like aspect.
func isContentRectTrusted(
    contentPoints: CGRect,
    windowSize: CGSize,
    expectedAspect: Double?,
    tolerance: Double = 0.02
) -> Bool {
    guard contentPoints.width >= 50, contentPoints.height >= 50 else { return false }
    let bounds = CGRect(origin: .zero, size: windowSize).insetBy(dx: -1, dy: -1)
    guard bounds.contains(contentPoints) else { return false }
    let aspect = longShortAspect(contentPoints.size)
    if let expectedAspect, expectedAspect > 0 {
        return abs(aspect / expectedAspect - 1) <= tolerance
    }
    return (1.2...2.4).contains(aspect)
}

func longShortAspect(_ size: CGSize) -> Double {
    let long = Double(max(size.width, size.height))
    let short = Double(max(1, min(size.width, size.height)))
    return long / short
}

/// Crop region as fractions of the captured window (top-left origin), so it can be applied to
/// whatever buffer size ScreenCaptureKit delivers during a resize transition.
struct CropPlan: Equatable {
    var normalized: CGRect
    var outputWidth: Int
    var outputHeight: Int

    /// Source rect in the buffer's pixel space with Core Image's bottom-left origin.
    func sourceRectForCoreImage(bufferWidth: Int, bufferHeight: Int) -> CGRect {
        let w = CGFloat(bufferWidth)
        let h = CGFloat(bufferHeight)
        // Round each edge (not `.integral`, which widens by float noise and leaks a border row).
        let minX = (normalized.minX * w).rounded()
        let maxX = (normalized.maxX * w).rounded()
        let minY = ((1 - normalized.maxY) * h).rounded()
        let maxY = ((1 - normalized.minY) * h).rounded()
        return CGRect(x: minX, y: minY, width: maxX - minX, height: maxY - minY)
            .intersection(CGRect(x: 0, y: 0, width: w, height: h))
    }
}

/// Describes what a slot encodes: the window region (whole window or cropped content) and output size.
struct SlotGeometry: Equatable {
    /// Capture buffer size requested from ScreenCaptureKit.
    var captureWidth: Int
    var captureHeight: Int
    var outputWidth: Int
    var outputHeight: Int
    var crop: CropPlan?
    /// Why a requested content crop could not be applied, such as `accessibility_not_trusted`.
    /// Nil when the picture is what the caller asked for.
    var untrustedReason: String?

    var trusted: Bool { untrustedReason == nil }

    /// Trust as stream events report it; `untrustedReason` is absent while trusted.
    var trustFields: [String: Any] {
        var fields: [String: Any] = ["geometryTrusted": trusted]
        if let untrustedReason { fields["untrustedReason"] = untrustedReason }
        return fields
    }

    static func make(
        windowPixelWidth: Int,
        windowPixelHeight: Int,
        contentPixels: PixelRect?,
        maxLongEdge: Int,
        untrustedReason: String? = nil
    ) -> SlotGeometry {
        guard let content = contentPixels else {
            let out = scaledOutputDimensions(sourceWidth: windowPixelWidth, sourceHeight: windowPixelHeight, maxLongEdge: maxLongEdge)
            return SlotGeometry(
                captureWidth: out.width,
                captureHeight: out.height,
                outputWidth: out.width,
                outputHeight: out.height,
                crop: nil,
                untrustedReason: untrustedReason
            )
        }
        let out = scaledOutputDimensions(sourceWidth: content.width, sourceHeight: content.height, maxLongEdge: maxLongEdge)
        let normalized = CGRect(
            x: CGFloat(content.x) / CGFloat(windowPixelWidth),
            y: CGFloat(content.y) / CGFloat(windowPixelHeight),
            width: CGFloat(content.width) / CGFloat(windowPixelWidth),
            height: CGFloat(content.height) / CGFloat(windowPixelHeight)
        )
        return SlotGeometry(
            captureWidth: windowPixelWidth,
            captureHeight: windowPixelHeight,
            outputWidth: out.width,
            outputHeight: out.height,
            crop: CropPlan(normalized: normalized, outputWidth: out.width, outputHeight: out.height),
            untrustedReason: untrustedReason
        )
    }
}
