import AVFoundation
import QuartzCore

/// Puts each new picture generation on a layer of its own, and says when that layer has it ready.
/// Everything but the callbacks' own hops happens on the main thread.
@available(iOS 17.4, macOS 14.4, *)
final class LayerDisplay: @unchecked Sendable {
  /// The new layer has its first frame; later ones of this generation go straight to the renderer.
  var onAttached: ((_ token: Int, _ renderer: AVSampleBufferVideoRenderer) -> Void)?
  /// The layer posted that its first frame is ready for display.
  var onReady: ((_ token: Int) -> Void)?
  /// Whether there is a view to show frames in.
  var onHosted: ((Bool) -> Void)?
  #if DEBUG
    /// Tests withhold the confirmation the platform would give.
    var withholdsReady = false
  #endif

  private weak var host: CALayer?
  private var layer: AVSampleBufferDisplayLayer?
  private var observer: NSObjectProtocol?

  /// A player shows in one view at a time.
  @MainActor func attach(to host: CALayer) {
    guard host !== self.host else { return }
    removeLayer()
    self.host = host
    onHosted?(true)
  }

  /// Without a view named, detaches from whichever has the player.
  @MainActor func detach(from view: CALayer? = nil) {
    guard let host, view == nil || view === host else { return }
    removeLayer()
    self.host = nil
    onHosted?(false)
  }

  @MainActor func layout() {
    guard let host else { return }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    layer?.frame = host.bounds
    CATransaction.commit()
  }

  /// One transaction removes the old layer and adds the new one, so the old picture cannot outlive
  /// the switch.
  func swap(to sample: CMSampleBuffer, token: Int) {
    DispatchQueue.main.async { [self] in
      MainActor.assumeIsolated {
        guard let host else { return }
        let next = AVSampleBufferDisplayLayer()
        next.videoGravity = .resizeAspect
        next.frame = host.bounds
        let added = NotificationCenter.default.addObserver(
          forName: .AVSampleBufferDisplayLayerReadyForDisplayDidChange, object: next, queue: .main
        ) { [weak self, weak next] _ in
          MainActor.assumeIsolated {
            guard let self, let next, next === self.layer, next.isReadyForDisplay else { return }
            #if DEBUG
              if self.withholdsReady { return }
            #endif
            self.onReady?(token)
          }
        }
        next.sampleBufferRenderer.enqueue(sample)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        removeLayer()
        host.addSublayer(next)
        CATransaction.commit()
        layer = next
        observer = added
        onAttached?(token, next.sampleBufferRenderer)
      }
    }
  }

  @MainActor private func removeLayer() {
    if let observer { NotificationCenter.default.removeObserver(observer) }
    observer = nil
    layer?.removeFromSuperlayer()
    layer = nil
  }
}
