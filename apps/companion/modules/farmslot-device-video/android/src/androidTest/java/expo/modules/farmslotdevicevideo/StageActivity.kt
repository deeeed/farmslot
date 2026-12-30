package expo.modules.farmslotdevicevideo

import android.app.Activity
import android.os.Bundle
import android.view.WindowManager

/** Shows one player's surface. */
class StageActivity : Activity() {
  internal lateinit var surface: PictureSurface

  override fun onCreate(state: Bundle?) {
    super.onCreate(state)
    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    surface = PictureSurface(this)
    setContentView(surface)
  }
}
