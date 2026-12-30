package expo.modules.farmslotdevicevideo

import java.io.File
import java.nio.ByteBuffer
import kotlin.random.Random
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class ParserTest {
  private val vectors =
    JSONArray(File(System.getProperty("farmslot.vectors")!!).readText()).let { all ->
      List(all.length()) { all.getJSONObject(it) }
    }

  private fun bytes(hex: String) = hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

  private fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it) }

  /** A read-only view at an offset, as OkHttp's `ByteString` gives. */
  private fun message(bytes: ByteArray): ByteBuffer =
    ByteBuffer.wrap(byteArrayOf(9, 9, 9) + bytes).apply { position(3) }.slice().asReadOnlyBuffer()

  @Test
  fun goldenVectors() {
    assertTrue(vectors.size > 35)
    for (vector in vectors) {
      val name = vector.getString("name")
      val expect = vector.getJSONObject("expect")
      val message = message(bytes(vector.getString("message")))
      when (expect.getString("kind")) {
        "ignored" -> assertNull(name, StreamFrame.parse(message))
        "truncated" ->
          assertThrows(name, StreamFrame.Truncated::class.java) { StreamFrame.parse(message) }
        else -> {
          val frame = StreamFrame.parse(message)!!
          checkHeader(name, frame, expect)
          checkUnits(name, frame, expect)
        }
      }
    }
  }

  private fun checkHeader(name: String, frame: StreamFrame, expect: JSONObject) {
    val fields =
      mapOf(
        "keyFrame" to frame.keyFrame,
        "discontinuity" to frame.discontinuity,
        "geometryTrusted" to frame.geometryTrusted,
        "catchUp" to frame.catchUp,
        "focusTier" to frame.focusTier,
        "resourceIndex" to frame.resourceIndex,
        "captureGen" to frame.captureGen,
        "geomGen" to frame.geomGen,
        "seq" to frame.seq,
        "width" to frame.width,
        "height" to frame.height,
      )
    for ((field, value) in fields) assertEquals("$name: $field", expect.get(field), value)
    assertEquals(name, expect.getLong("capturePtsUs"), frame.capturePtsUs)
  }

  private fun checkUnits(name: String, frame: StreamFrame, expect: JSONObject) {
    val unit = AccessUnit(frame.payload)
    val payload = if (frame.payload.limit() == 0) "" else hex(unit.copy(0 until frame.payload.limit()))
    assertEquals(name, expect.getString("payload"), payload)
    assertEquals(name, expect.opt("sps").takeIf { it != JSONObject.NULL }, unit.sps?.let { hex(unit.copy(it)) })
    assertEquals(name, expect.opt("pps").takeIf { it != JSONObject.NULL }, unit.pps?.let { hex(unit.copy(it)) })
    val units = expect.getJSONArray("units")
    assertEquals(name, List(units.length(), units::getString), unit.units.map { hex(unit.copy(it)) })
    val size = unit.sps?.let { SequenceParameterSet.parse(unit.copy(it)) }
    val coded = expect.optJSONArray("codedSize")?.let { listOf(it.getLong(0), it.getLong(1)) }
    assertEquals(name, coded, size?.let { listOf(it.codedWidth, it.codedHeight) })
    assertEquals(name, expect.getBoolean("sizeAccepted"), size?.sizeAccepted ?: false)
  }

  /** Only `Truncated` may escape: any out-of-bounds read throws something else and fails this. */
  @Test
  fun fuzz() {
    val seconds = System.getProperty("farmslot.fuzzSeconds")!!.toLong()
    val seeds = vectors.map { bytes(it.getString("message")) }
    val seed = System.nanoTime()
    val random = Random(seed)
    val end = System.nanoTime() + seconds * 1_000_000_000
    var runs = 0
    while (System.nanoTime() < end) {
      val message = mutate(seeds.random(random), random)
      runs++
      try {
        val frame = StreamFrame.parse(message(message)) ?: continue
        val unit = AccessUnit(frame.payload)
        unit.units.forEach(unit::copy)
        unit.sps?.let { SequenceParameterSet.parse(unit.copy(it)) }
      } catch (_: StreamFrame.Truncated) {
        // The one refusal the parser may give.
      } catch (error: RuntimeException) {
        throw AssertionError("seed $seed: ${hex(message)}", error)
      }
    }
    println("fuzz: $runs messages in $seconds s")
  }

  private fun mutate(seed: ByteArray, random: Random): ByteArray {
    var message = seed.copyOf()
    repeat(random.nextInt(1, 9)) {
      if (message.isEmpty()) return@repeat
      val at = random.nextInt(message.size)
      when (random.nextInt(4)) {
        0 -> message[at] = random.nextInt().toByte()
        1 -> message[at] = (message[at].toInt() xor (1 shl random.nextInt(8))).toByte()
        2 -> message = message.copyOf(at)
        else ->
          message =
            message.copyOf(at) + byteArrayOf(0, 0, 1, 0x67) + message.copyOfRange(at, message.size)
      }
    }
    // Half the time repair the length, so mutations reach the splitter and the SPS reader.
    if (message.size >= 24 && random.nextBoolean()) {
      message[0] = 0xDE.toByte()
      ByteBuffer.wrap(message).putInt(20, message.size - 24)
    }
    return message
  }
}
