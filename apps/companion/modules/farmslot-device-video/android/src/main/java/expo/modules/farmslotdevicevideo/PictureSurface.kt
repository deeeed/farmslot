package expo.modules.farmslotdevicevideo

import android.content.Context
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.widget.FrameLayout

/** A `SurfaceView` in the largest centred rectangle with the picture's shape. */
internal class PictureSurface(context: Context) :
  FrameLayout(context), SurfaceHolder.Callback, Viewport {
  private val surfaceView = SurfaceView(context)
  private var picture = 0 to 0

  /** The size the last `surfaceChanged` reported. */
  private var surface = 0 to 0
  private var awaited: Int? = null

  var engine: VideoEngine? = null
    set(next) {
      if (field === next) return
      field?.let { old ->
        old.viewport = null
        old.surfaceDestroyed()
      }
      field = next
      next?.viewport = this
      if (surfaceView.holder.surface.isValid) next?.surfaceCreated(surfaceView.holder.surface)
    }

  init {
    addView(surfaceView)
    surfaceView.holder.addCallback(this)
  }

  /** The decoder's thread. */
  override fun fit(width: Int, height: Int, switchId: Int) {
    post {
      picture = width to height
      awaited = switchId
      place()
      reportFit()
    }
  }

  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) = place()

  private fun place() {
    val (wide, high) = target()
    surfaceView.measure(
      MeasureSpec.makeMeasureSpec(wide, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(high, MeasureSpec.EXACTLY),
    )
    val left = (width - wide) / 2
    val top = (height - high) / 2
    surfaceView.layout(left, top, left + wide, top + high)
  }

  /** The rule of `pointerToVideoFraction`, so touches land on the pixel under them. */
  private fun target(): Pair<Int, Int> {
    val (wide, high) = picture
    if (wide == 0 || high == 0 || width == 0 || height == 0) return width to height
    val scale = minOf(width.toDouble() / wide, height.toDouble() / high)
    return Math.round(wide * scale).toInt() to Math.round(high * scale).toInt()
  }

  private fun reportFit() {
    val switchId = awaited ?: return
    if (surface != target()) return
    awaited = null
    engine?.fitted(switchId)
  }

  override fun surfaceCreated(holder: SurfaceHolder) {
    engine?.surfaceCreated(holder.surface)
  }

  override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
    surface = width to height
    reportFit()
  }

  override fun surfaceDestroyed(holder: SurfaceHolder) {
    surface = 0 to 0
    engine?.surfaceDestroyed()
  }
}
