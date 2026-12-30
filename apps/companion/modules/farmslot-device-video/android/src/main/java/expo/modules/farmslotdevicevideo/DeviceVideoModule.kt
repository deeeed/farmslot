package expo.modules.farmslotdevicevideo

import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.Collections
import java.util.WeakHashMap

class DeviceVideoModule : Module() {
  private val players: MutableSet<DeviceVideoPlayer> =
    Collections.synchronizedSet(Collections.newSetFromMap(WeakHashMap()))

  override fun definition() = ModuleDefinition {
    Name("FarmslotDeviceVideo")

    Constant("contractVersion") { 1 }

    Constant("supported") { H264Decoder.supported }

    OnActivityEntersBackground { setActive(false) }

    OnActivityEntersForeground { setActive(true) }

    Class(DeviceVideoPlayer::class) {
      Constructor { sourceId: Int ->
        val context = appContext.reactContext ?: throw Exceptions.ReactContextLost()
        DeviceVideoPlayer(appContext, context, sourceId).also(players::add)
      }

      Function("arm") { player: DeviceVideoPlayer, resourceIndex: Int -> player.arm(resourceIndex) }
    }

    View(DeviceVideoView::class) {
      Prop("player") { view: DeviceVideoView, player: DeviceVideoPlayer? -> view.player = player }
    }
  }

  private fun setActive(active: Boolean) {
    synchronized(players) { players.forEach { it.engine.setActive(active) } }
  }
}
