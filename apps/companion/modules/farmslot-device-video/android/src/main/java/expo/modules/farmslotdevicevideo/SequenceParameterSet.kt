package expo.modules.farmslotdevicevideo

/** The coded picture size an SPS declares (ITU-T H.264, 7.3.2.1.1), read before a decoder sees it. */
internal data class SequenceParameterSet(val codedWidth: Long, val codedHeight: Long) {
  val sizeAccepted get() = codedWidth in CODED_BOUNDS && codedHeight in CODED_BOUNDS

  companion object {
    private val CODED_BOUNDS = 2L..8192L
    private val HIGH_PROFILES = setOf(100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135)

    /** Null when the unit ends early or holds an impossible value. */
    fun parse(nal: ByteArray): SequenceParameterSet? =
      try {
        read(BitReader(nal))
      } catch (_: Unreadable) {
        null // The caller reports an SPS it cannot read; there is nothing more to say here.
      }

    private fun read(bits: BitReader): SequenceParameterSet {
      val profile = (bits.read(24) shr 16).toInt()
      bits.golomb()
      if (profile in HIGH_PROFILES) skipHighProfile(bits)
      bits.golomb()
      skipPictureOrder(bits)
      bits.golomb()
      bits.read(1)
      val columns = bits.golomb() + 1
      val rows = bits.golomb() + 1
      val framesOnly = bits.read(1)
      return SequenceParameterSet(columns * 16, rows * 16 * (2 - framesOnly))
    }

    private fun skipHighProfile(bits: BitReader) {
      val chroma = bits.golomb()
      if (chroma == 3L) bits.read(1)
      bits.golomb()
      bits.golomb()
      bits.read(1)
      if (bits.read(1) == 0L) return
      for (list in 0 until if (chroma == 3L) 12 else 8) {
        if (bits.read(1) == 1L) skipScalingList(bits, if (list < 6) 16 else 64)
      }
    }

    private fun skipScalingList(bits: BitReader, size: Int) {
      var last = 8L
      repeat(size) {
        last = (last + bits.signedGolomb()) and 255
        // A zero ends the list: the rest repeats the last scale.
        if (last == 0L) return
      }
    }

    private fun skipPictureOrder(bits: BitReader) {
      when (bits.golomb()) {
        0L -> bits.golomb()
        1L -> {
          bits.read(1)
          bits.golomb()
          bits.golomb()
          val cycle = bits.golomb()
          if (cycle > 255) throw Unreadable()
          repeat(cycle.toInt()) { bits.golomb() }
        }
        2L -> Unit
        else -> throw Unreadable()
      }
    }
  }
}

private class Unreadable : Exception()

/** Reads the bits behind a NAL unit's one-byte header, without the emulation prevention bytes. */
private class BitReader(private val bytes: ByteArray) {
  private var at = 1
  private var bit = 0
  private var zeros = 0

  fun read(count: Int): Long {
    var value = 0L
    repeat(count) {
      if (bit == 0 && zeros >= 2 && at < bytes.size && bytes[at].toInt() == 3) {
        at++
        zeros = 0
      }
      if (at >= bytes.size) throw Unreadable()
      value = value shl 1 or (bytes[at].toLong() shr (7 - bit) and 1)
      if (++bit == 8) {
        zeros = if (bytes[at].toInt() == 0) zeros + 1 else 0
        bit = 0
        at++
      }
    }
    return value
  }

  fun golomb(): Long {
    var zeros = 0
    while (read(1) == 0L) if (++zeros > 31) throw Unreadable()
    return (1L shl zeros) - 1 + read(zeros)
  }

  fun signedGolomb(): Long = golomb().let { if (it and 1 == 1L) (it + 1) / 2 else -(it / 2) }
}
