package expo.modules.farmslotdevicevideo

import java.nio.ByteBuffer

/**
 * The gateway's `0xDE` envelope: `StreamFrameV2` in `packages/protocol/src/transport/stream-frame-v2.ts`.
 * The golden vectors in `test-vectors/` hold this parser to that codec.
 */
internal class StreamFrame(
  val keyFrame: Boolean,
  val discontinuity: Boolean,
  val geometryTrusted: Boolean,
  val catchUp: Boolean,
  val focusTier: Boolean,
  val resourceIndex: Int,
  val captureGen: Int,
  val geomGen: Int,
  val seq: Int,
  /** The sender's hint. The decoder's cropped output is authoritative. */
  val width: Int,
  val height: Int,
  val capturePtsUs: Long,
  /** One Annex B access unit, from index 0 to its limit; shares the message's storage. */
  val payload: ByteBuffer,
  /** What [payload] keeps in memory: the message can carry more than the frame. */
  val messageBytes: Int,
) {
  class Truncated : Exception("The gateway sent a truncated video frame")

  companion object {
    const val HEADER_BYTES = 24
    private const val MAGIC = 0xDE

    /** Null for a message that is not `0xDE`, which is ignored. Throws when bytes are missing. */
    fun parse(message: ByteBuffer): StreamFrame? {
      val raw = message.slice()
      if (raw.limit() == 0 || raw.u8(0) != MAGIC) return null
      if (raw.limit() < HEADER_BYTES) throw Truncated()
      val flags = raw.u8(1)
      val payloadBytes = raw.getInt(20).toLong() and 0xFFFFFFFFL
      val messageBytes = raw.limit()
      if (payloadBytes > messageBytes - HEADER_BYTES) throw Truncated()
      raw.position(HEADER_BYTES)
      raw.limit(HEADER_BYTES + payloadBytes.toInt())
      return StreamFrame(
        keyFrame = flags and 1 != 0,
        discontinuity = flags and (1 shl 1) != 0,
        geometryTrusted = flags and (1 shl 2) != 0,
        catchUp = flags and (1 shl 6) != 0,
        focusTier = flags and (1 shl 7) != 0,
        resourceIndex = flags shr 3 and 7,
        captureGen = raw.u16(2),
        geomGen = raw.u16(4),
        seq = raw.u16(6),
        width = raw.u16(8),
        height = raw.u16(10),
        capturePtsUs = raw.getLong(12),
        payload = raw.slice(),
        messageBytes = messageBytes,
      )
    }

    private fun ByteBuffer.u16(at: Int) = getShort(at).toInt() and 0xFFFF
  }
}

internal fun ByteBuffer.u8(at: Int) = get(at).toInt() and 0xFF
