package expo.modules.farmslotdevicevideo

import android.content.Context
import android.os.Build
import android.os.PowerManager
import expo.modules.farmslotwebsocket.SocketBinarySink
import expo.modules.farmslotwebsocket.VideoSockets
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.sharedobjects.SharedObject
import okio.ByteString

/** One playback attempt, owned by JavaScript. `release()` ends it. */
internal class DeviceVideoPlayer(appContext: AppContext, context: Context, sourceId: Int) :
  SharedObject(appContext), SocketBinarySink {
  val engine = VideoEngine(::send)
  private val thermal = ThermalWatch(context) { state -> emit("thermal", state) }

  /** The view's surface callbacks still reach the engine while React removes the view. */
  override val releasesAfterPendingViewUpdates = true

  init {
    VideoSockets.attach(this, sourceId)
  }

  override fun receive(message: ByteString) = engine.receive(message)

  /** JavaScript owns what the end of the connection means; the last picture stays until it acts. */
  override fun ended() = Unit

  fun arm(resourceIndex: Int) {
    engine.arm(resourceIndex)
    // Nobody was listening at construction, and a phone that is already hot sends no change.
    thermal.start()
  }

  override fun sharedObjectDidRelease() {
    super.sharedObjectDidRelease()
    thermal.stop()
    engine.stop()
  }

  private fun send(event: VideoEvent) {
    when (event) {
      is VideoEvent.Painted -> {
        val picture = event.picture
        emit(
          "painted",
          mapOf(
            "captureGen" to picture.captureGen,
            "geomGen" to picture.geomGen,
            "geometryTrusted" to picture.geometryTrusted,
            "width" to picture.width,
            "height" to picture.height,
          ),
        )
      }
      VideoEvent.InputSuspended -> emit("inputSuspended")
      is VideoEvent.Progress -> emit("progress", event.stats)
      VideoEvent.NeedKeyframe -> emit("needKeyframe")
      is VideoEvent.DecodeError ->
        emit("decodeError", mapOf("message" to event.message, "code" to event.code))
    }
  }
}

/** Reports each change of `nominal`, `serious` and `critical`. Before API 29 there is none. */
private class ThermalWatch(context: Context, private val report: (String) -> Unit) {
  private val power = context.getSystemService(PowerManager::class.java)
  private var last = "nominal"
  private var stop: (() -> Unit)? = null

  /** Android calls a new listener with the current state. */
  @Synchronized
  fun start() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || stop != null) return
    val listener = PowerManager.OnThermalStatusChangedListener(::changed)
    power.addThermalStatusListener(listener)
    stop = { power.removeThermalStatusListener(listener) }
  }

  @Synchronized
  fun stop() {
    stop?.invoke()
    stop = null
  }

  private fun changed(status: Int) {
    val state =
      when {
        status >= PowerManager.THERMAL_STATUS_CRITICAL -> "critical"
        status == PowerManager.THERMAL_STATUS_SEVERE -> "serious"
        else -> "nominal"
      }
    if (state == last) return
    last = state
    report(state)
  }
}
