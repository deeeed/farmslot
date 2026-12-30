package expo.modules.farmslotdevicevideo

import android.media.MediaCodec
import android.media.MediaFormat
import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import android.view.Surface
import java.util.concurrent.atomic.AtomicBoolean
import okio.ByteString

/** The view, which sizes its surface to the picture because a surface stretches what it shows. */
internal interface Viewport {
  /** Calls [VideoEngine.fitted] with [switchId] once the surface has this shape. */
  fun fit(width: Int, height: Int, switchId: Int)
}

/**
 * Decodes one resource's frames onto a surface. One thread owns the codec and all state here; the
 * socket's thread only fills the mailbox, and [VideoOutput] guards the surface.
 */
internal class VideoEngine(private val emit: (VideoEvent) -> Unit) {
  /** A frame taken from the mailbox that still waits for an input buffer. */
  private class Input(val item: QueuedFrame) {
    val unit = AccessUnit(item.frame.payload)
  }

  private class Decoding(val item: QueuedFrame, val submittedAt: Long)

  private class Picture(
    val index: Int,
    val ptsUs: Long,
    val item: QueuedFrame,
    val identity: PictureIdentity,
  )

  private class Rendered(val item: QueuedFrame, val switchId: Int)

  private val thread = HandlerThread(THREAD_NAME, Process.THREAD_PRIORITY_DISPLAY).apply { start() }
  val handler = Handler(thread.looper)
  val output = VideoOutput(onCodecLost = { codec -> onHandler { if (isCurrent(codec)) lostCodec() } })
  @Volatile var viewport: Viewport? = null

  /** Tests drop the confirmation the platform would give. */
  @Volatile var withholdsRendered = false

  private val mailbox = FrameMailbox()
  private val drainQueued = AtomicBoolean()
  private val stats = PlayerStats(System.nanoTime())
  /** Nothing more is decoded or shown; only `stop` still has work to do. */
  private var ended = false
  private var active = true
  private var ticking = false
  private var askedAt = System.nanoTime() - KEYFRAME_INTERVAL_MS * NS_PER_MS

  private var decoder: H264Decoder? = null
  private var waiting: Input? = null
  private val inputs = ArrayDeque<Int>()
  private val decoding = sortedMapOf<Long, Decoding>()
  private val ready = ArrayDeque<Picture>()
  private val rendered = sortedMapOf<Long, Rendered>()
  private var size = 0 to 0
  private var lastPtsUs = 0L
  private var presentQueued = false
  private var retriedTransient = false

  private var hosted = false
  /** Decoded and not yet shown: no surface, or the surface does not have its shape yet. */
  private var held: Picture? = null
  private var identity: PictureIdentity? = null
  private var switchId = 0
  private var fitting = false
  private var confirmed = false
  private var suspended = true
  private var everDecoded = false
  /** The first keyframe decoded since a picture was last shown; 0 for none. */
  private var unshownSince = 0L

  /** Any thread. Accepts this resource's frames, starting with any that arrived early. */
  fun arm(resourceIndex: Int) {
    mailbox.arm(resourceIndex)
    onHandler {
      if (!ticking) handler.postDelayed(::tick, TICK_MS)
      ticking = true
      drain()
    }
  }

  /** The socket's reader thread, in order. */
  fun receive(message: ByteString) {
    val frame =
      try {
        StreamFrame.parse(message.asByteBuffer())
      } catch (error: StreamFrame.Truncated) {
        return onHandler { fail(PlayerFailure.TRUNCATED_MESSAGE, error.message.orEmpty()) }
      }
    mailbox.receive(frame ?: return, System.nanoTime())
    if (drainQueued.compareAndSet(false, true)) onHandler { drain() }
  }

  /** Off while the app cannot use the decoder. Errors that causes are not the video's. */
  fun setActive(active: Boolean) = onHandler {
    if (this.active == active) return@onHandler
    this.active = active
    if (active) drain() else lostCodec()
  }

  fun stop() {
    if (thread.isAlive) handler.post(::close)
  }

  private fun close() {
    ended = true
    handler.removeCallbacksAndMessages(null)
    lostCodec()
    mailbox.clear()
    output.close()
    thread.quitSafely()
  }

  /** Main thread. */
  fun surfaceCreated(surface: Surface) {
    output.surfaceCreated(surface)
    onHandler { hostChanged(guarded { output.bind() } ?: false) }
  }

  /** Main thread. Nothing renders to the surface once this returns. */
  fun surfaceDestroyed() {
    output.surfaceDestroyed()
    onHandler { hostChanged(false) }
  }

  fun fitted(switchId: Int) = onHandler {
    if (switchId != this.switchId || !fitting) return@onHandler
    fitting = false
    held?.let {
      held = null
      render(it)
    }
  }

  private fun onHandler(work: () -> Unit) {
    if (thread.isAlive) handler.post { if (!ended) work() }
  }

  // Decoding

  private fun drain() {
    drainQueued.set(false)
    while (active && !ended) {
      val next = waiting ?: Input(mailbox.take()?.also(stats::arrived) ?: break)
      waiting = next
      if (!prepare(next)) {
        waiting = null
        continue
      }
      val index = inputs.removeFirstOrNull() ?: break
      waiting = null
      if (!submit(next, index)) break
    }
    askIfStarved()
  }

  /** False when the frame cannot be decoded. */
  private fun prepare(input: Input): Boolean {
    val item = input.item
    if (item.frame.keyFrame && guarded { configure(input) } == null) return false
    if (decoder == null) {
      mailbox.decoderLost()
      return false
    }
    if (input.unit.units.isEmpty()) {
      mailbox.finished(item)
      return false
    }
    return true
  }

  /** Rebuilds only when a keyframe carries both parameter sets and either one changed. */
  private fun configure(input: Input) {
    val unit = input.unit
    val sps = unit.copy(unit.sps ?: return)
    val pps = unit.copy(unit.pps ?: return)
    if (decoder?.matches(sps, pps) == true) return
    releaseCodec()
    decoder = H264Decoder.start(sps, pps, output, Callback(), handler)
    decoder?.codec?.setOnFrameRenderedListener(::frameRendered, handler)
    mailbox.decoderReplaced(input.item)
  }

  /** False when the codec took nothing and the loop must stop. */
  private fun submit(input: Input, index: Int): Boolean {
    val codec = decoder?.codec ?: return false
    val frame = input.item.frame
    // Identifies the frame in later callbacks, so it must be new even when a replay goes back.
    val ptsUs = maxOf(frame.capturePtsUs, lastPtsUs + 1)
    try {
      val buffer = codec.getInputBuffer(index) ?: throw DecoderException("The decoder lost a buffer")
      val size = frame.payload.limit()
      if (size > buffer.capacity())
        throw DecoderException("A $size byte frame does not fit the decoder")
      buffer.clear()
      buffer.put(frame.payload.duplicate())
      val flags = if (frame.keyFrame) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0
      codec.queueInputBuffer(index, 0, size, ptsUs, flags)
    } catch (error: MediaCodec.CodecException) {
      if (!error.isTransient || retriedTransient) return failed(error)
      inputs.addFirst(index)
      waiting = input
      retryTransient()
      return false
    } catch (error: IllegalStateException) {
      return failed(error)
    } catch (error: DecoderException) {
      return failed(error)
    }
    lastPtsUs = ptsUs
    val now = System.nanoTime()
    if (frame.keyFrame && unshownSince == 0L) unshownSince = now
    decoding[ptsUs] = Decoding(input.item, now)
    return true
  }

  private fun failed(error: Exception): Boolean {
    decodeFailed(error)
    return false
  }

  private fun retryTransient() {
    retriedTransient = true
    handler.postDelayed({ if (!ended) drain() }, TRANSIENT_RETRY_MS)
  }

  private fun decodeFailed(error: Exception) {
    lostCodec()
    if (!active) return
    val code =
      when (error) {
        is MediaCodec.CodecException -> error.errorCode
        is DecoderException -> error.code
        else -> 0
      }
    emit(VideoEvent.DecodeError(error.message ?: error.javaClass.simpleName, code))
    askIfStarved()
  }

  /** Runs a codec call; a failure becomes a decode error and null. */
  private fun <T : Any> guarded(work: () -> T): T? =
    try {
      work()
    } catch (error: RuntimeException) {
      decodeFailed(error)
      null
    } catch (error: DecoderException) {
      decodeFailed(error)
      null
    } catch (error: java.io.IOException) {
      decodeFailed(error)
      null
    }

  private fun isCurrent(codec: MediaCodec) = decoder?.codec === codec

  private fun lostCodec() {
    releaseCodec()
    waiting = null
    mailbox.decoderLost()
  }

  private fun releaseCodec() {
    decoder?.let { output.release(it.codec) }
    decoder = null
    inputs.clear()
    decoding.clear()
    ready.clear()
    rendered.clear()
    held = null
  }

  private inner class Callback : MediaCodec.Callback() {
    override fun onInputBufferAvailable(codec: MediaCodec, index: Int) {
      if (!isCurrent(codec)) return
      inputs += index
      drain()
    }

    override fun onOutputFormatChanged(codec: MediaCodec, format: MediaFormat) {
      if (isCurrent(codec)) size = format.croppedSize()
    }

    override fun onOutputBufferAvailable(
      codec: MediaCodec,
      index: Int,
      info: MediaCodec.BufferInfo,
    ) {
      if (isCurrent(codec)) decoded(index, info.presentationTimeUs)
    }

    override fun onError(codec: MediaCodec, error: MediaCodec.CodecException) {
      if (!isCurrent(codec)) return
      if (error.isTransient && !retriedTransient) retryTransient() else decodeFailed(error)
    }
  }

  private fun decoded(index: Int, ptsUs: Long) {
    val done = decoding.remove(ptsUs)
    // Output follows decode order, so an earlier frame without output is never coming.
    val lost = decoding.headMap(ptsUs)
    lost.values.forEach { mailbox.finished(it.item) }
    lost.clear()
    if (done == null) return skip(index)
    mailbox.finished(done.item)
    stats.decoded(System.nanoTime() - done.submittedAt)
    everDecoded = true
    retriedTransient = false
    val frame = done.item.frame
    ready +=
      Picture(
        index,
        ptsUs,
        done.item,
        PictureIdentity(
          frame.captureGen, frame.geomGen, frame.geometryTrusted, size.first, size.second),
      )
    // Behind the callbacks already waiting, so frames that are ready together show only the newest.
    if (!presentQueued) onHandler { present() }
    presentQueued = true
    askIfStarved()
  }

  private fun askIfStarved() {
    if (active && !ended && mailbox.shouldAskKeyframe) askKeyframe()
  }

  /** The gateway answers one request a second; the tick repeats one that came too early. */
  private fun askKeyframe() {
    val now = System.nanoTime()
    if (now - askedAt < KEYFRAME_LIMIT_MS * NS_PER_MS) return
    askedAt = now
    emit(VideoEvent.NeedKeyframe)
  }

  // Display

  private fun present() {
    presentQueued = false
    val newest = ready.removeLastOrNull() ?: return
    val skipped = ready.toList()
    ready.clear()
    skipped.forEach { skip(it.index) }
    when {
      !hosted -> hold(newest)
      newest.identity != identity -> beginSwitch(newest)
      fitting -> hold(newest)
      else -> render(newest)
    }
  }

  private fun hold(picture: Picture) {
    held?.let { skip(it.index) }
    held = picture
  }

  /** Gives a buffer back without showing it. */
  private fun skip(index: Int) {
    guarded { decoder?.codec?.releaseOutputBuffer(index, false) ?: Unit }
  }

  /** Touches stop before the new picture can appear, and resume when the system confirms it. */
  private fun beginSwitch(picture: Picture) {
    suspendInput()
    identity = picture.identity
    confirmed = false
    fitting = true
    val id = ++switchId
    hold(picture)
    viewport?.fit(picture.identity.width, picture.identity.height, id)
    handler.postDelayed({ fitted(id) }, FIT_LIMIT_MS)
    awaitConfirmation(id, CONFIRMATION_TRIES)
  }

  private fun render(picture: Picture) {
    val codec = decoder?.codec ?: return
    rendered[picture.ptsUs] = Rendered(picture.item, switchId)
    if (guarded { output.render(codec, picture.index) } != true) return
    unshownSince = 0
    stats.painted()
  }

  /** The system may batch this and, before Android 14, leave frames out. Any later frame will do. */
  private fun frameRendered(codec: MediaCodec, ptsUs: Long, atNs: Long) {
    if (ended || withholdsRendered || !isCurrent(codec)) return
    val frame = rendered[ptsUs] ?: return
    rendered.headMap(ptsUs + 1).clear()
    stats.presented(frame.item, atNs)
    if (confirmed || frame.switchId != switchId) return
    confirmed = true
    suspended = false
    emit(VideoEvent.Painted(identity ?: return))
  }

  /** A later frame of the same picture can bring the confirmation, so ask for one. */
  private fun awaitConfirmation(id: Int, triesLeft: Int) {
    handler.postDelayed(
      {
        if (ended || id != switchId || confirmed) return@postDelayed
        if (active && triesLeft == 0)
          return@postDelayed fail(
            PlayerFailure.UNCONFIRMED_PICTURE, "The screen did not confirm the new picture")
        if (active) askKeyframe()
        awaitConfirmation(id, if (active) triesLeft - 1 else triesLeft)
      },
      KEYFRAME_INTERVAL_MS,
    )
  }

  private fun hostChanged(hosted: Boolean) {
    this.hosted = hosted
    switchId++
    identity = null
    fitting = false
    unshownSince = 0
    suspendInput()
    val picture = held
    when {
      !hosted -> Unit
      picture != null -> beginSwitch(picture.also { held = null })
      // The last picture went with the old surface, and a still screen sends no other.
      everDecoded -> askKeyframe()
    }
  }

  private fun suspendInput() {
    if (suspended) return
    suspended = true
    emit(VideoEvent.InputSuspended)
  }

  // Once a second

  private fun tick() {
    if (ended) return
    val now = System.nanoTime()
    emit(VideoEvent.Progress(stats.report(now, mailbox.received, mailbox.dropped)))
    handler.postDelayed(::tick, TICK_MS)
    if (!active || !hosted) return
    askIfStarved()
    if (unshownSince != 0L && now - unshownSince >= PAINT_LIMIT_MS * NS_PER_MS)
      fail(PlayerFailure.NOTHING_PAINTED, "No picture appeared within 3 s of a keyframe")
  }

  private fun fail(failure: PlayerFailure, message: String) {
    ended = true
    lostCodec()
    emit(VideoEvent.DecodeError(message, failure.code))
  }

  private companion object {
    const val THREAD_NAME = "farmslot-device-video"
    const val NS_PER_MS = 1_000_000L
    const val TICK_MS = 1_000L
    /** The gateway ignores a request within a second of the last, so stay clear of timer jitter. */
    const val KEYFRAME_LIMIT_MS = 1_020L
    /** Above the limit: a Handler counts whole milliseconds and can fire just under its delay. */
    const val KEYFRAME_INTERVAL_MS = 1_050L
    const val PAINT_LIMIT_MS = 3_000L
    const val TRANSIENT_RETRY_MS = 100L
    const val FIT_LIMIT_MS = 100L
    const val CONFIRMATION_TRIES = 3
  }
}

private fun MediaFormat.croppedSize(): Pair<Int, Int> {
  fun side(from: String, to: String, whole: String) =
    if (containsKey(from) && containsKey(to)) getInteger(to) - getInteger(from) + 1
    else getInteger(whole)
  return side("crop-left", "crop-right", MediaFormat.KEY_WIDTH) to
    side("crop-top", "crop-bottom", MediaFormat.KEY_HEIGHT)
}
