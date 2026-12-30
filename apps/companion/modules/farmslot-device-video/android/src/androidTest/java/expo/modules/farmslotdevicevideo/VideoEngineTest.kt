package expo.modules.farmslotdevicevideo

import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.View
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.util.Collections
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** Real codec, real surface. */
@RunWith(AndroidJUnit4::class)
class VideoEngineTest {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()
  private val events = Collections.synchronizedList(mutableListOf<VideoEvent>())
  private lateinit var stage: StageActivity
  private lateinit var engine: VideoEngine

  @Before
  fun open() {
    val intent =
      Intent(instrumentation.targetContext, StageActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    // The activity belongs to the test package, which a library's tests share with their target.
    stage = instrumentation.startActivitySync(intent) as StageActivity
    makeEngine()
  }

  @After
  fun close() {
    engine.stop()
    onMain { stage.finish() }
    instrumentation.waitForIdleSync()
  }

  private fun onMain(work: () -> Unit) = instrumentation.runOnMainSync(work)

  private fun makeEngine() {
    events.clear()
    engine = VideoEngine(events::add)
    onMain { stage.surface.engine = engine }
  }

  private val seen get() = synchronized(events) { events.toList() }
  private val pictures get() = seen.filterIsInstance<VideoEvent.Painted>().map { it.picture }
  private val requests get() = seen.count { it == VideoEvent.NeedKeyframe }
  private val suspensions get() = seen.count { it == VideoEvent.InputSuspended }
  private val errors get() = seen.filterIsInstance<VideoEvent.DecodeError>()

  private fun stat(name: String) =
    seen.filterIsInstance<VideoEvent.Progress>().lastOrNull()?.stats?.get(name) as? Int ?: 0

  private fun await(what: String, seconds: Int = 5, done: () -> Boolean) {
    val end = SystemClock.uptimeMillis() + seconds * 1000
    while (!done()) {
      assertTrue("Timed out: $what. Seen: $seen", SystemClock.uptimeMillis() < end)
      SystemClock.sleep(5)
    }
  }

  /** Sends at about 60 fps. */
  /**
   * Paced by the clock, since an emulator's sleep can take twice as long as asked.
   * `catchUp` frames are never dropped, for tests that must not depend on the host's speed.
   * The stall tests go at 30 a second, because an emulator's decoder pauses by itself for longer
   * than eight frames take at 60. FrameMailboxTest covers the limit itself.
   */
  private fun stream(clip: Clip, frames: IntRange, fps: Int = 60, catchUp: Boolean = false) {
    val start = SystemClock.uptimeMillis()
    for (index in frames) {
      engine.receive(clip.message(index, catchUp = catchUp))
      val next = start + (index - frames.first + 1) * 1_000L / fps
      SystemClock.sleep(maxOf(0, next - SystemClock.uptimeMillis()))
    }
  }

  private fun begin(clip: Clip) {
    engine.arm(Clip.RESOURCE)
    engine.receive(clip.message(0))
    await("first picture") { pictures.isNotEmpty() }
  }

  @Test
  fun everyFrameIsDecodedAndTheSizeIsTheCroppedOne() {
    // 360 high is coded as 368 and cropped.
    val clip = Clip(640, 360, 60)
    engine.arm(Clip.RESOURCE)
    stream(clip, 0..59, catchUp = true)
    await("60 decoded") { stat("decoded") == 60 }
    assertEquals(listOf(PictureIdentity(1, 1, true, 640, 360)), pictures)
    assertEquals(listOf(60, 0, 0, 0), listOf(stat("received"), stat("dropped"), requests, errors.size))
  }

  @Test
  fun aKeyframeAheadOfArmPaintsWithoutARequest() {
    val clip = Clip(176, 320, 1)
    repeat(ADMISSIONS) { attempt ->
      if (attempt > 0) {
        engine.stop()
        makeEngine()
      }
      engine.receive(clip.message(0))
      engine.arm(Clip.RESOURCE)
      await("attempt $attempt") { pictures.isNotEmpty() }
      assertEquals(0, requests)
    }
  }

  @Test
  fun eachGenerationIsConfirmedAfterInputStops() {
    val portrait = Clip(176, 320, 1)
    val landscape = Clip(320, 176, 3)
    begin(portrait)
    engine.receive(landscape.message(0, geomGen = 2))
    await("landscape") { pictures.size == 2 }
    val view = stage.surface.getChildAt(0)
    assertEquals(stage.surface.width, view.width)
    assertEquals(Math.round(stage.surface.width * 176.0 / 320).toInt(), view.height)
    engine.receive(landscape.message(1, captureGen = 2, geomGen = 2))
    await("generation") { pictures.size == 3 }
    engine.receive(landscape.message(2, captureGen = 2, geomGen = 2, trusted = false))
    await("trust") { pictures.size == 4 }
    assertEquals(listOf(176, 320, 320, 320), pictures.map { it.width })
    val order = seen.mapNotNull {
      when (it) {
        is VideoEvent.Painted -> "painted"
        VideoEvent.InputSuspended -> "suspended"
        else -> null
      }
    }
    val switch = listOf("suspended", "painted")
    assertEquals(listOf("painted") + switch + switch + switch, order)
  }

  @Test
  fun withoutConfirmationInputStaysSuspendedAndTheAttemptEnds() {
    val clip = Clip(176, 320, 2)
    begin(clip)
    engine.withholdsRendered = true
    engine.receive(clip.message(1, geomGen = 2))
    await("the end", 8) { errors.isNotEmpty() }
    assertEquals(PlayerFailure.UNCONFIRMED_PICTURE.code, errors.single().code)
    assertEquals(listOf(1, 1, 3), listOf(pictures.size, suspensions, requests))
  }

  @Test
  fun aShortStallLosesNothing() {
    val clip = Clip(176, 320, 31)
    begin(clip)
    engine.handler.post { SystemClock.sleep(100) }
    stream(clip, 1..30, fps = 30)
    await("all decoded") { stat("decoded") == 31 }
    assertEquals(listOf(0, 0), listOf(stat("dropped"), requests))
  }

  @Test
  fun aLongStallAsksOnceAndRecovers() {
    val clip = Clip(176, 320, 141, keyAt = setOf(70))
    begin(clip)
    engine.handler.post { SystemClock.sleep(2_000) }
    stream(clip, 1..69, fps = 30)
    await("a request") { requests == 1 }
    val before = stat("decoded")
    stream(clip, 70..140, fps = 30)
    await("video again") { stat("decoded") >= before + 50 }
    assertEquals(0, errors.size)
  }

  @Test
  fun anOversizeKeyframeIsAnErrorAndTheNextOneRecovers() {
    val clip = Clip(176, 320, 1)
    begin(clip)
    engine.receive(Clip.envelope(OVERSIZE, key = true))
    await("the error") { errors.size == 1 }
    await("the request") { requests == 1 }
    engine.receive(clip.message(0, geomGen = 7))
    await("video again") { pictures.last().geomGen == 7 }
  }

  @Test
  fun corruptDeltasNeverCrashAndAKeyframeRecovers() {
    val clip = Clip(176, 320, 21)
    begin(clip)
    for (index in 1..20) {
      val bytes = clip.units[index].bytes.copyOf()
      for (at in 8 until bytes.size step 3) bytes[at] = (bytes[at].toInt() xor 0x5A).toByte()
      engine.receive(Clip.envelope(bytes, key = false))
      SystemClock.sleep(16)
    }
    engine.receive(clip.message(0, geomGen = 9))
    await("video again") { pictures.last().geomGen == 9 }
  }

  @Test
  fun aTruncatedMessageEndsTheAttempt() {
    engine.arm(Clip.RESOURCE)
    val whole = Clip(176, 320, 1).message(0)
    engine.receive(whole.substring(0, whole.size - 1))
    await("the end") { errors.isNotEmpty() }
    assertEquals(PlayerFailure.TRUNCATED_MESSAGE.code, errors.single().code)
  }

  @Test
  fun backgroundDropsTheDecoderWithoutAnError() {
    val clip = Clip(176, 320, 21)
    begin(clip)
    engine.setActive(false)
    stream(clip, 1..20)
    assertEquals(listOf(0, 0), listOf(requests, errors.size))
    engine.setActive(true)
    await("a request") { requests == 1 }
    engine.receive(clip.message(0, geomGen = 5))
    await("video again") { pictures.last().geomGen == 5 }
  }

  @Test
  fun aLostSurfaceStopsInputAndANewOneBringsThePictureBack() {
    val clip = Clip(176, 320, 2)
    begin(clip)
    onMain { stage.surface.getChildAt(0).visibility = View.GONE }
    await("input stops") { suspensions == 1 }
    onMain { stage.surface.getChildAt(0).visibility = View.VISIBLE }
    await("a request") { requests == 1 }
    engine.receive(clip.message(0))
    await("the picture") { pictures.size == 2 }
    assertEquals(0, errors.size)
  }

  /** The codec hangs for longer than the limit while the surface goes. */
  @Test
  fun aStuckCodecIsReleasedBeforeTheSurfaceIsGone() {
    val clip = Clip(176, 320, 1)
    begin(clip)
    engine.output.beforeMove = { SystemClock.sleep(1_500) }
    var took = 0L
    onMain {
      val start = SystemClock.uptimeMillis()
      stage.surface.engine = null
      took = SystemClock.uptimeMillis() - start
    }
    assertTrue("blocked for $took ms", took in 450..1_200)
    engine.output.beforeMove = {}
    onMain { stage.surface.engine = engine }
    SystemClock.sleep(1_600)
    engine.receive(clip.message(0, geomGen = 3))
    await("a new decoder") { pictures.last().geomGen == 3 }
  }

  @Test
  fun aStillScreenIsNotAFailure() {
    begin(Clip(176, 320, 1))
    SystemClock.sleep(STILL_MS)
    assertEquals(listOf(1, 0, 0, 0), listOf(pictures.size, errors.size, requests, suspensions))
  }

  /** The decoder does not share a thread with the app's main one. */
  @Test
  fun aBlockedMainThreadDoesNotStopDecoding() {
    val clip = Clip(176, 320, 61)
    begin(clip)
    Handler(Looper.getMainLooper()).post { SystemClock.sleep(500) }
    stream(clip, 1..60, catchUp = true)
    await("all decoded") { stat("decoded") == 61 }
    assertEquals(0, stat("dropped"))
  }

  @Test
  fun fiftyAttemptsLeaveNoThreadBehind() {
    val clip = Clip(176, 320, 1)
    repeat(50) { attempt ->
      if (attempt > 0) {
        engine.stop()
        makeEngine()
      }
      engine.arm(Clip.RESOURCE)
      engine.receive(clip.message(0))
      await("attempt $attempt") { pictures.isNotEmpty() }
    }
    engine.stop()
    await("every thread gone") {
      Thread.getAllStackTraces().keys.none { it.name.startsWith("farmslot-") }
    }
  }

  private companion object {
    val arguments = InstrumentationRegistry.getArguments()
    val ADMISSIONS = arguments.getString("admissions")?.toInt() ?: 100
    val STILL_MS = arguments.getString("stillMs")?.toLong() ?: 4_000L

    /** The `oversize width` vector's payload: 8208×160. */
    val OVERSIZE = "000000016742001fda002011590000000168ce3880000000016588840003017f".chunked(2).map { it.toInt(16).toByte() }.toByteArray()
  }
}
