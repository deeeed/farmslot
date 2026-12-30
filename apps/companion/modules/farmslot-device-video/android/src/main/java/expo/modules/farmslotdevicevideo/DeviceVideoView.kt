package expo.modules.farmslotdevicevideo

import android.content.Context
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.views.ExpoView

internal class DeviceVideoView(context: Context, appContext: AppContext) :
  ExpoView(context, appContext) {
  private val surface = PictureSurface(context)

  var player: DeviceVideoPlayer? = null
    set(next) {
      field = next
      surface.engine = next?.engine
    }

  init {
    addView(surface)
  }

  /** React Native lays out this view but not a child it did not create. */
  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
    surface.measure(
      MeasureSpec.makeMeasureSpec(r - l, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(b - t, MeasureSpec.EXACTLY),
    )
    surface.layout(0, 0, r - l, b - t)
  }
}
