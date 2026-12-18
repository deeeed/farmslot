import CoreImage
import CoreVideo
import Foundation

/// GPU (Metal-backed Core Image) crop + scale of a captured window buffer into an NV12 pool
/// buffer with exact even output dimensions, ahead of the encoder.
final class FrameCropper: @unchecked Sendable {
    private static let sharedContext = CIContext(options: [
        .useSoftwareRenderer: false,
        .cacheIntermediates: false,
        .workingColorSpace: NSNull(),
        .outputColorSpace: NSNull()
    ])

    private var pool: CVPixelBufferPool?
    private var poolWidth = 0
    private var poolHeight = 0

    /// Not thread-safe: called on the owning slot's sample queue only.
    func crop(_ source: CVPixelBuffer, plan: CropPlan) throws -> CVPixelBuffer {
        let pool = try outputPool(width: plan.outputWidth, height: plan.outputHeight)
        var output: CVPixelBuffer?
        let status = CVPixelBufferPoolCreatePixelBuffer(nil, pool, &output)
        guard status == kCVReturnSuccess, let output else {
            throw CaptureError.setupFailed("crop output buffer allocation failed: \(status)")
        }
        let bufferWidth = CVPixelBufferGetWidth(source)
        let bufferHeight = CVPixelBufferGetHeight(source)
        let sourceRect = plan.sourceRectForCoreImage(bufferWidth: bufferWidth, bufferHeight: bufferHeight)
        guard sourceRect.width >= 2, sourceRect.height >= 2 else {
            throw CaptureError.setupFailed("crop rect is outside the captured \(bufferWidth)x\(bufferHeight) buffer")
        }
        let sx = CGFloat(plan.outputWidth) / sourceRect.width
        let sy = CGFloat(plan.outputHeight) / sourceRect.height
        let image = CIImage(cvPixelBuffer: source)
            .cropped(to: sourceRect)
            .transformed(by: CGAffineTransform(translationX: -sourceRect.minX, y: -sourceRect.minY)
                .concatenating(CGAffineTransform(scaleX: sx, y: sy)))
        let destination = CIRenderDestination(pixelBuffer: output)
        let task = try Self.sharedContext.startTask(toRender: image, to: destination)
        _ = try task.waitUntilCompleted()
        return output
    }

    private func outputPool(width: Int, height: Int) throws -> CVPixelBufferPool {
        if let pool, poolWidth == width, poolHeight == height {
            return pool
        }
        let attributes: [String: Any] = [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            kCVPixelBufferWidthKey as String: width,
            kCVPixelBufferHeightKey as String: height,
            kCVPixelBufferIOSurfacePropertiesKey as String: [:] as [String: Any],
            kCVPixelBufferMetalCompatibilityKey as String: true
        ]
        var created: CVPixelBufferPool?
        let status = CVPixelBufferPoolCreate(nil, [kCVPixelBufferPoolMinimumBufferCountKey as String: 3] as CFDictionary, attributes as CFDictionary, &created)
        guard status == kCVReturnSuccess, let created else {
            throw CaptureError.setupFailed("crop pool creation failed for \(width)x\(height): \(status)")
        }
        pool = created
        poolWidth = width
        poolHeight = height
        return created
    }
}
