package expo.modules.farmslotdevicevideo

import java.nio.ByteBuffer

/** The NAL units of one Annex B payload, as ranges into it. */
internal class AccessUnit(private val bytes: ByteBuffer) {
  /** The last ones in the payload. They configure the decoder and are not decoded in band. */
  var sps: IntRange? = null
    private set
  var pps: IntRange? = null
    private set

  /** Every other unit, in order. */
  val units = mutableListOf<IntRange>()

  /** Units follow `00 00 01`. Trailing zeros belong to the next start code or to padding. */
  init {
    var start = -1
    var at = 0
    while (at + 2 < bytes.limit()) {
      val third = bytes.u8(at + 2)
      if (third > 1) {
        at += 3
      } else if (third == 1 && bytes.u8(at) == 0 && bytes.u8(at + 1) == 0) {
        if (start >= 0) add(start, at)
        start = at + 3
        at += 3
      } else {
        at += 1
      }
    }
    if (start >= 0) add(start, bytes.limit())
  }

  /** Size of [writeUnits]'s output. */
  val unitBytes get() = units.sumOf { START_CODE.size + it.last - it.first + 1 }

  /** Annex B again, without the parameter sets. */
  fun writeUnits(out: ByteBuffer) {
    val source = bytes.duplicate()
    for (unit in units) {
      out.put(START_CODE)
      source.limit(unit.last + 1).position(unit.first)
      out.put(source)
    }
  }

  fun copy(range: IntRange) = ByteArray(range.last - range.first + 1) { bytes.get(range.first + it) }

  private fun add(start: Int, limit: Int) {
    var end = limit
    while (end > start && bytes.u8(end - 1) == 0) end--
    if (end == start) return
    when (bytes.u8(start) and 31) {
      7 -> sps = start until end
      8 -> pps = start until end
      else -> units += start until end
    }
  }

  companion object {
    val START_CODE = byteArrayOf(0, 0, 0, 1)
  }
}
