package expo.modules.farmslotdevicevideo

internal class QueuedFrame(
  val frame: StreamFrame,
  /** `System.nanoTime()`. */
  val receivedAt: Long,
  /** From the gateway's replay or the park. */
  val replay: Boolean,
  /** A replay, or a live frame stuck behind one: decoded in full, outside the backlog count. */
  val exempt: Boolean,
) {
  val cost get() = frame.messageBytes
}

/**
 * What waits between the socket and the decoder. It never drops a delta that later ones need and
 * then goes on: after a loss it admits nothing until the next keyframe. Safe from any thread.
 */
internal class FrameMailbox {
  var received = 0
    @Synchronized get
    private set
  var dropped = 0
    @Synchronized get
    private set
  /** Keyframes that start a new source, and breaks in the gateway's numbering. */
  var discontinuities = 0
    @Synchronized get
    private set
  var seqGaps = 0
    @Synchronized get
    private set
  private var lastSeq: Int? = null
  var bytes = 0
    @Synchronized get
    private set
  private val queue = ArrayDeque<QueuedFrame>()
  private val parked = mutableListOf<QueuedFrame>()
  private var resourceIndex: Int? = null

  /** Live frames the decoder holds. */
  private var decoding = 0

  /** Queued frames the backlog count leaves out, and how many of those are replays themselves. */
  private var exempt = 0
  private var replays = 0
  private var needsKey = true

  /** Something was lost, so waiting quietly will not bring the picture back. */
  private var starved = false

  /**
   * True once the decoder has caught up: a keyframe asked for earlier would only queue again. Until
   * `arm` there is no subscription to ask through.
   */
  val shouldAskKeyframe: Boolean
    @Synchronized
    get() = resourceIndex != null && needsKey && starved && queue.isEmpty() && decoding == 0

  @Synchronized
  fun receive(frame: StreamFrame, now: Long) {
    val armed = resourceIndex ?: return park(frame, now)
    if (frame.resourceIndex != armed) return
    count(frame)
    admit(frame, now, frame.catchUp)
  }

  /** Accepts this resource's frames, starting with any that arrived early. */
  @Synchronized
  fun arm(index: Int) {
    if (resourceIndex != null) return
    resourceIndex = index
    val early = parked.toList()
    parked.clear()
    bytes = 0
    for (item in early) {
      if (item.frame.resourceIndex != index) continue
      count(item.frame)
      admit(item.frame, item.receivedAt, true)
    }
  }

  /** The next frame, which stays here until the decoder can have it: a keyframe may replace it. */
  @Synchronized fun peek(): QueuedFrame? = queue.firstOrNull()

  /** False when [item] is no longer next. */
  @Synchronized fun take(item: QueuedFrame) = queue.firstOrNull() === item && take() != null

  @Synchronized
  fun take(): QueuedFrame? {
    val next = queue.removeFirstOrNull() ?: return null
    bytes -= next.cost
    if (next.exempt) exempt-- else decoding++
    if (next.replay) replays--
    return next
  }

  /** The decoder is done with a frame `take` returned. */
  @Synchronized
  fun finished(item: QueuedFrame) {
    if (!item.exempt) decoding = maxOf(0, decoding - 1)
  }

  /** A new decoder holds nothing yet; the keyframe that made it is still here. */
  @Synchronized
  fun decoderReplaced() {
    decoding = 0
  }

  /** The decoder is gone, and with it every frame it held. A waiting keyframe can start the next. */
  @Synchronized
  fun decoderLost() {
    decoding = 0
    starved = true
    if (queue.firstOrNull()?.frame?.keyFrame != true) loseAll()
  }

  @Synchronized
  fun clear() {
    queue.clear()
    parked.clear()
    bytes = 0
    exempt = 0
    replays = 0
  }

  /** For diagnostics only: TCP keeps the order, and a replay repeats old numbers. */
  private fun count(frame: StreamFrame) {
    received++
    if (frame.discontinuity) discontinuities++
    if (frame.catchUp) return
    if (lastSeq?.let { frame.seq != (it + 1 and 0xFFFF) } == true) seqGaps++
    lastSeq = frame.seq
  }

  private fun admit(frame: StreamFrame, now: Long, replay: Boolean) {
    if (frame.keyFrame) {
      dropped += queue.size
      clear()
      needsKey = false
      starved = false
    } else if (needsKey) {
      dropped++
      starved = true
      return
    }
    val item = QueuedFrame(frame, now, replay, exempt = replay || replays > 0)
    if (bytes + item.cost > BYTE_LIMIT) {
      dropped++
      return loseAll()
    }
    if (!item.exempt && !frame.keyFrame && decoding + queue.size - exempt >= BACKLOG_LIMIT) {
      dropped++
      return loseDeltas()
    }
    if (item.exempt) exempt++
    if (replay) replays++
    bytes += item.cost
    queue += item
  }

  private fun loseAll() {
    dropped += queue.size
    clear()
    needsKey = true
    starved = true
  }

  private fun loseDeltas() {
    val before = queue.size
    queue.removeAll { !it.exempt && !it.frame.keyFrame }
    dropped += before - queue.size
    bytes = queue.sumOf { it.cost }
    needsKey = true
    starved = true
  }

  /** Until `arm` names the resource, keep each one's latest keyframe and what follows it. */
  private fun park(frame: StreamFrame, now: Long) {
    val index = frame.resourceIndex
    if (frame.keyFrame) {
      parked.removeAll { it.frame.resourceIndex == index }
      bytes = parked.sumOf { it.cost }
    } else if (parked.none { it.frame.resourceIndex == index }) {
      starved = true
      return
    }
    val item = QueuedFrame(frame, now, replay = true, exempt = true)
    if (bytes + item.cost > PARK_LIMIT) {
      parked.clear()
      bytes = 0
      starved = true
      return
    }
    bytes += item.cost
    parked += item
  }

  companion object {
    const val BACKLOG_LIMIT = 8
    const val BYTE_LIMIT = 8 * 1024 * 1024
    const val PARK_LIMIT = 4 * 1024 * 1024
  }
}
