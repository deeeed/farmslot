package expo.modules.farmslotdevicevideo

import android.graphics.SurfaceTexture
import android.media.MediaCodec
import android.view.Surface
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * The one surface the codec renders to. Every call that renders to or changes it holds [lock]:
 * Android forbids touching a surface once `surfaceDestroyed` has returned, and a check beforehand
 * cannot stop a render already in progress.
 */
internal class VideoOutput(private val onCodecLost: (MediaCodec) -> Unit) {
  private val lock = Any()

  /**
   * Held for the whole of a codec's release. A second `MediaCodec.release()` returns at once while
   * the first still runs, so only this lock shows that the codec is gone. Taken after [lock].
   */
  private val releaseLock = Any()

  /** The view's surface, from the moment it exists until the moment it starts to go. */
  @Volatile private var wanted: Surface? = null

  /** What the codec renders to; null while that is the placeholder. */
  private var bound: Surface? = null

  /** Read without the lock by the watchdog, which runs because the lock is stuck. */
  @Volatile private var codec: MediaCodec? = null
  private var placeholderTexture: SurfaceTexture? = null
  private var placeholder: Surface? = null

  /** Tests make the codec hang here, inside the locks. */
  var beforeMove: () -> Unit = {}
  var beforeRelease: (MediaCodec) -> Unit = {}

  fun surfaceCreated(surface: Surface) {
    wanted = surface
  }

  /** Moves the codec to the view's surface. False when it went away meanwhile. */
  fun bind(): Boolean =
    synchronized(lock) {
      val surface = wanted ?: return false
      if (bound !== surface) codec?.setOutputSurface(surface)
      bound = surface
      true
    }

  /**
   * Main thread, from `surfaceDestroyed`. Returns once nothing renders to the surface: the codec
   * has moved to the placeholder or, if that takes too long, has been released.
   */
  fun surfaceDestroyed() {
    wanted = null
    val safe = CountDownLatch(1)
    thread(name = "farmslot-video-detach") {
      synchronized(lock) { leaveSurface() }
      safe.countDown()
    }
    if (safe.await(DETACH_LIMIT_MS, TimeUnit.MILLISECONDS)) return
    val stuck = codec
    thread(name = "farmslot-video-watchdog") {
      stuck?.let(::letGo)
      safe.countDown()
      stuck?.let(onCodecLost)
    }
    safe.await()
  }

  private fun leaveSurface() {
    // The view can have a new surface by the time a slow move gets the lock.
    if (wanted != null || bound == null) return
    bound = null
    val moving = codec ?: return
    try {
      beforeMove()
      moving.setOutputSurface(placeholder())
    } catch (_: RuntimeException) {
      // The codec failed, was released or cannot use the placeholder. Without it nothing renders, and the engine starts another.
      letGo(moving)
      onCodecLost(moving)
    }
  }

  /** Configures and starts [next] on the current surface. */
  fun start(next: MediaCodec, configure: (Surface) -> Unit) {
    synchronized(lock) {
      codec = next
      val surface = wanted
      configure(surface ?: placeholder())
      bound = surface
    }
  }

  /** False when there is no surface to show it on; the buffer goes back either way. */
  fun render(from: MediaCodec, index: Int): Boolean =
    synchronized(lock) {
      val visible = wanted != null && bound === wanted
      from.releaseOutputBuffer(index, visible)
      visible
    }

  fun release(old: MediaCodec) {
    synchronized(lock) {
      // Known to the watchdog until it is gone.
      letGo(old)
      if (codec === old) codec = null
    }
  }

  /** Returns once the codec is gone, whoever began its release. */
  private fun letGo(old: MediaCodec) =
    synchronized(releaseLock) {
      beforeRelease(old)
      old.release()
    }

  /** After the last codec is released. */
  fun close() {
    synchronized(lock) {
      placeholder?.release()
      placeholderTexture?.release()
      placeholder = null
      placeholderTexture = null
    }
  }

  private fun placeholder(): Surface =
    placeholder
      ?: SurfaceTexture(false).let { texture ->
        placeholderTexture = texture
        Surface(texture).also { placeholder = it }
      }

  private companion object {
    const val DETACH_LIMIT_MS = 500L
  }
}
