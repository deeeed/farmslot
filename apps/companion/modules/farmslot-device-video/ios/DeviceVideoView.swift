import ExpoModulesCore

final class DeviceVideoView: ExpoView {
  var player: DeviceVideoPlayer? {
    didSet {
      guard player !== oldValue, #available(iOS 17.4, *) else { return }
      oldValue?.engine?.display.detach(from: layer)
      player?.engine?.display.attach(to: layer)
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    if #available(iOS 17.4, *) { player?.engine?.display.layout() }
  }
}
