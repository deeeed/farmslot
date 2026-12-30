package expo.modules.farmslotdevicevideo

import kotlin.math.ceil
import kotlin.math.roundToInt

/** Counts since the attempt began, and timings for the current second. Times are `nanoTime`. */
internal class PlayerStats(private var reportedAt: Long) {
  private var decoded = 0
  private var painted = 0
  private var paintedBefore = 0
  private val decodeMs = mutableListOf<Double>()
  private val presentMs = mutableListOf<Double>()
  private val delayMs = mutableListOf<Double>()

  /** Both clocks start anywhere, so only the change above the smallest difference means something. */
  private var smallestDelay = Double.MAX_VALUE

  fun arrived(item: QueuedFrame) {
    // A replay was captured long before it was sent.
    if (item.replay) return
    val delay = item.receivedAt / 1e6 - item.frame.capturePtsUs / 1e3
    smallestDelay = minOf(smallestDelay, delay)
    delayMs += delay - smallestDelay
  }

  fun decoded(tookNs: Long) {
    decoded++
    decodeMs += tookNs / 1e6
  }

  fun painted() {
    painted++
  }

  /** When the system says the frame reached the display. Null for a replayed frame, whose wait says nothing. */
  fun presented(receivedAt: Long?, atNs: Long) {
    if (receivedAt != null) presentMs += (atNs - receivedAt) / 1e6
  }

  fun report(now: Long, mailbox: FrameMailbox): Map<String, Any> {
    val elapsed = maxOf(now - reportedAt, 1_000_000L) / 1e9
    val report = mapOf(
      "received" to mailbox.received,
      "decoded" to decoded,
      "painted" to painted,
      "dropped" to mailbox.dropped,
      "discontinuities" to mailbox.discontinuities,
      "seqGaps" to mailbox.seqGaps,
      "fps" to ((painted - paintedBefore) / elapsed).roundToInt(),
      "decodeP95Ms" to p95(decodeMs),
      "receiveToPresentP95Ms" to p95(presentMs),
      "networkDelayP95Ms" to p95(delayMs),
    )
    reportedAt = now
    paintedBefore = painted
    decodeMs.clear()
    presentMs.clear()
    delayMs.clear()
    return report
  }

  /** Zero for a second without samples. */
  private fun p95(values: List<Double>): Double {
    if (values.isEmpty()) return 0.0
    val rank = ceil(values.size * 0.95).toInt() - 1
    return (values.sorted()[rank] * 100).roundToInt() / 100.0
  }
}
