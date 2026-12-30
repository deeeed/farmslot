package expo.modules.farmslotdevicevideo

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import android.os.Handler
import java.nio.ByteBuffer

internal class DecoderException(message: String, val code: Int = 0, cause: Throwable? = null) :
  Exception(message, cause)

/** One `MediaCodec` in asynchronous mode, bound to one pair of parameter sets. */
internal class H264Decoder
private constructor(val codec: MediaCodec, private val sps: ByteArray, private val pps: ByteArray) {
  fun matches(sps: ByteArray, pps: ByteArray) =
    this.sps.contentEquals(sps) && this.pps.contentEquals(pps)

  companion object {
    private const val MIME = MediaFormat.MIMETYPE_VIDEO_AVC
    private const val SMALLEST_INPUT = 64 * 1024
    private val START_CODE = byteArrayOf(0, 0, 0, 1)

    /** The placeholder surface needs API 26. */
    val supported by lazy {
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && candidates().isNotEmpty()
    }

    fun start(
      sps: ByteArray,
      pps: ByteArray,
      output: VideoOutput,
      callback: MediaCodec.Callback,
      handler: Handler,
    ): H264Decoder {
      val size =
        SequenceParameterSet.parse(sps) ?: throw DecoderException("The video has an unreadable SPS")
      if (!size.sizeAccepted)
        throw DecoderException(
          "The video is ${size.codedWidth}×${size.codedHeight}, outside 2 to 8192"
        )
      val info = candidates().firstOrNull() ?: throw DecoderException("This phone has no H.264 decoder")
      val open = { tuned: Boolean ->
        val codec = MediaCodec.createByCodecName(info.name)
        try {
          output.start(codec) { surface ->
            codec.setCallback(callback, handler)
            codec.configure(format(size, sps, pps, info, tuned), surface, null, 0)
            codec.start()
          }
          codec
        } catch (error: RuntimeException) {
          output.release(codec)
          throw error
        }
      }
      val codec =
        try {
          open(true)
        } catch (_: RuntimeException) {
          // Some decoders reject the optional keys; a plain configuration must work or report why.
          open(false)
        }
      return H264Decoder(codec, sps, pps)
    }

    private fun format(
      size: SequenceParameterSet,
      sps: ByteArray,
      pps: ByteArray,
      info: MediaCodecInfo,
      tuned: Boolean,
    ): MediaFormat {
      val width = size.codedWidth.toInt()
      val height = size.codedHeight.toInt()
      return MediaFormat.createVideoFormat(MIME, width, height).apply {
        setByteBuffer("csd-0", ByteBuffer.wrap(START_CODE + sps))
        setByteBuffer("csd-1", ByteBuffer.wrap(START_CODE + pps))
        setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, maxOf(width * height * 3 / 2, SMALLEST_INPUT))
        if (!tuned) return@apply
        setInteger(MediaFormat.KEY_PRIORITY, 0)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && info.hasLowLatency())
          setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
      }
    }

    /** Hardware decoders first. */
    private fun candidates(): List<MediaCodecInfo> =
      MediaCodecList(MediaCodecList.REGULAR_CODECS)
        .codecInfos
        .filter { info ->
          !info.isEncoder &&
            !info.name.endsWith(".secure") &&
            info.supportedTypes.any { it.equals(MIME, ignoreCase = true) }
        }
        .sortedByDescending { it.isHardware() }

    private fun MediaCodecInfo.isHardware() =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) isHardwareAccelerated
      else !name.startsWith("OMX.google.") && !name.startsWith("c2.android.")

    private fun MediaCodecInfo.hasLowLatency() =
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
        getCapabilitiesForType(MIME)
          .isFeatureSupported(MediaCodecInfo.CodecCapabilities.FEATURE_LowLatency)
  }
}
