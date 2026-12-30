import ExpoModulesCore

struct UnsupportedSystemException: Error, CustomStringConvertible {
  let description = "Native device video needs iOS 17.4"
}

public final class DeviceVideoModule: Module {
  public func definition() -> ModuleDefinition {
    Name("FarmslotDeviceVideo")

    Constant("contractVersion") { 1 }

    /// Earlier systems cannot confirm that a new picture is on screen.
    Constant("supported") { () -> Bool in
      if #available(iOS 17.4, *) { return true }
      return false
    }

    Class(DeviceVideoPlayer.self) {
      Constructor { (sourceId: Int) -> DeviceVideoPlayer in
        guard #available(iOS 17.4, *) else { throw UnsupportedSystemException() }
        return DeviceVideoPlayer(sourceId: sourceId)
      }

      Function("arm") { (player: DeviceVideoPlayer, resourceIndex: Int) in
        if #available(iOS 17.4, *) { player.arm(resourceIndex) }
      }
    }

    View(DeviceVideoView.self) {
      Prop("player") { (view: DeviceVideoView, player: DeviceVideoPlayer?) in
        view.player = player
      }
    }
  }
}
