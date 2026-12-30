import QuartzCore

#if canImport(UIKit)
  import UIKit

  /// The layer needs a window for the system to render it.
  @MainActor private let window: UIWindow = {
    let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 400, height: 800))
    window.rootViewController = UIViewController()
    window.isHidden = false
    return window
  }()
  @MainActor func showHost(_ layer: CALayer) { window.layer.addSublayer(layer) }
#else
  @MainActor func showHost(_ layer: CALayer) {}
#endif
