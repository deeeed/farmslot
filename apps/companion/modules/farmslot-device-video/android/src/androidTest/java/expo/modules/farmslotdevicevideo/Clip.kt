package expo.modules.farmslotdevicevideo

import android.media.MediaCodec
import android.media.MediaCodecInfo.CodecCapabilities
import android.media.MediaFormat
import android.os.Bundle
import android.os.SystemClock
import java.nio.ByteBuffer
import java.nio.ByteOrder
import okio.ByteString
import okio.ByteString.Companion.toByteString

/** A moving picture from the device's own H.264 encoder: access unit 0 is a keyframe. */
internal class Clip(private val width: Int, private val height: Int, frames: Int, keyAt: Set<Int> = setOf()) {
  class Unit(val bytes: ByteArray, val key: Boolean)

  val units: List<Unit> = encode(frames, keyAt)

  fun message(
    index: Int,
    captureGen: Int = 1,
    geomGen: Int = 1,
    trusted: Boolean = true,
    catchUp: Boolean = false,
  ): ByteString =
    units[index].let { envelope(it.bytes, it.key, captureGen, geomGen, trusted, catchUp, width, height) }

  private fun encode(frames: Int, keyAt: Set<Int>): List<Unit> {
    val format = MediaFormat.createVideoFormat("video/avc", width, height).apply {
      setInteger(MediaFormat.KEY_COLOR_FORMAT, CodecCapabilities.COLOR_FormatYUV420Flexible)
      setInteger(MediaFormat.KEY_BIT_RATE, 2_000_000)
      setInteger(MediaFormat.KEY_FRAME_RATE, 60)
      setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 600)
    }
    val codec = MediaCodec.createEncoderByType("video/avc")
    return try {
      codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
      codec.start()
      encode(codec, frames, keyAt)
    } finally {
      codec.release()
    }
  }

  private fun encode(codec: MediaCodec, frames: Int, keyAt: Set<Int>): List<Unit> {
    val deadline = SystemClock.uptimeMillis() + 30_000
    val out = mutableListOf<Unit>()
    var sets = ByteArray(0)
    var sent = 0
    val info = MediaCodec.BufferInfo()
    while (out.size < frames) {
      check(SystemClock.uptimeMillis() < deadline) { "The encoder stopped at ${out.size}" }
      // One frame at a time, so that a requested keyframe lands on the frame meant for it.
      if (sent <= frames && sent == out.size) {
        val input = codec.dequeueInputBuffer(10_000)
        if (input >= 0) {
          if (sent in keyAt)
            codec.setParameters(
              Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) })
          paint(codec, input, sent)
          codec.queueInputBuffer(input, 0, width * height * 3 / 2, sent * 16_667L, 0)
          sent++
        }
      }
      val index = codec.dequeueOutputBuffer(info, 10_000)
      if (index < 0) continue
      val bytes = ByteArray(info.size)
      codec.getOutputBuffer(index)!!.apply { position(info.offset) }.get(bytes)
      codec.releaseOutputBuffer(index, false)
      val key = info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME != 0
      if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0) sets = bytes
      else out += Unit(if (key) sets + bytes else bytes, key)
    }
    return out
  }

  private fun paint(codec: MediaCodec, input: Int, frame: Int) {
    val image = codec.getInputImage(input)!!
    for ((plane, layer) in image.planes.withIndex()) {
      val rows = if (plane == 0) height else height / 2
      val columns = if (plane == 0) width else width / 2
      for (row in 0 until rows) for (column in 0 until columns) {
        val value = if (plane == 0) 40 + (row + frame * 4) % 160 else 128
        layer.buffer.put(row * layer.rowStride + column * layer.pixelStride, value.toByte())
      }
    }
  }

  companion object {
    fun envelope(
      payload: ByteArray,
      key: Boolean,
      captureGen: Int = 1,
      geomGen: Int = 1,
      trusted: Boolean = true,
      catchUp: Boolean = false,
      width: Int = 0,
      height: Int = 0,
      ptsUs: Long = System.nanoTime() / 1000,
    ): ByteString {
      val flags =
        (if (key) 1 else 0) or (if (trusted) 4 else 0) or (RESOURCE shl 3) or
          (if (catchUp) 64 else 0)
      return ByteBuffer.allocate(StreamFrame.HEADER_BYTES + payload.size)
        .order(ByteOrder.BIG_ENDIAN)
        .put(0xDE.toByte())
        .put(flags.toByte())
        .putShort(captureGen.toShort())
        .putShort(geomGen.toShort())
        .putShort(0)
        .putShort(width.toShort())
        .putShort(height.toShort())
        .putLong(ptsUs)
        .putInt(payload.size)
        .put(payload)
        .array()
        .toByteString()
    }

    const val RESOURCE = 2
  }
}
