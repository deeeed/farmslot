package expo.modules.farmslotdevicevideo

import java.nio.ByteBuffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The same cases as `FrameMailboxTests.swift`. */
class FrameMailboxTest {
  private val mailbox = FrameMailbox()
  private var seq = 0

  private fun send(
    key: Boolean = false,
    catchUp: Boolean = false,
    resource: Int = 0,
    bytes: Int = 100,
    trailing: Int = 0,
    discontinuity: Boolean = false,
  ) {
    seq++
    mailbox.receive(
      StreamFrame(
        keyFrame = key,
        discontinuity = discontinuity,
        geometryTrusted = true,
        catchUp = catchUp,
        focusTier = false,
        resourceIndex = resource,
        captureGen = 1,
        geomGen = 1,
        seq = seq,
        width = 0,
        height = 0,
        capturePtsUs = 0,
        payload = ByteBuffer.allocate(bytes),
        messageBytes = StreamFrame.HEADER_BYTES + bytes + trailing,
      ),
      0,
    )
  }

  private fun takeAll() =
    generateSequence(mailbox::take).map {
      mailbox.finished(it)
      it.frame.seq
    }.toList()

  @Test
  fun parksFromTheLatestKeyframeUntilArmed() {
    send()
    send(key = true)
    send()
    send(key = true, resource = 3)
    send(key = true)
    send()
    assertNull(mailbox.take())
    mailbox.arm(0)
    assertEquals(listOf(5, 6), takeAll())
    assertFalse(mailbox.shouldAskKeyframe)
    send(resource = 3)
    assertEquals(listOf<Int>(), takeAll())
  }

  @Test
  fun parkedFramesAreOutsideTheBacklogCount() {
    send(key = true)
    repeat(30) { send() }
    mailbox.arm(0)
    assertEquals(31, takeAll().size)
  }

  @Test
  fun aParkOverflowAsksForAKeyframeOnceArmed() {
    send(key = true, bytes = FrameMailbox.PARK_LIMIT / 2)
    send(bytes = FrameMailbox.PARK_LIMIT / 2)
    assertEquals(0, mailbox.bytes)
    send()
    mailbox.arm(0)
    assertEquals(listOf<Int>(), takeAll())
    assertTrue(mailbox.shouldAskKeyframe)
    send(key = true)
    assertFalse(mailbox.shouldAskKeyframe)
    assertEquals(listOf(4), takeAll())
  }

  @Test
  fun theNinthWaitingFrameDropsTheDeltasAndAsksOnlyOnceDrained() {
    mailbox.arm(0)
    send(key = true)
    repeat(7) { send() }
    assertEquals(0, mailbox.dropped)
    send()
    assertEquals(8, mailbox.dropped)
    assertFalse(mailbox.shouldAskKeyframe)
    assertEquals(listOf(1), takeAll())
    assertTrue(mailbox.shouldAskKeyframe)
    send()
    assertEquals(listOf<Int>(), takeAll())
    send(key = true)
    send()
    assertEquals(listOf(11, 12), takeAll())
  }

  @Test
  fun framesInTheDecoderCount() {
    mailbox.arm(0)
    send(key = true)
    repeat(7) { send() }
    val held = List(8) { mailbox.take()!! }
    send()
    assertEquals(1, mailbox.dropped)
    assertFalse(mailbox.shouldAskKeyframe)
    held.forEach(mailbox::finished)
    assertTrue(mailbox.shouldAskKeyframe)
  }

  @Test
  fun aReplayAndTheLiveFramesBehindItAreDecodedInFull() {
    mailbox.arm(0)
    send(key = true, catchUp = true)
    repeat(40) { send(catchUp = true) }
    repeat(20) { send() }
    assertEquals(61, takeAll().size)
    assertEquals(0, mailbox.dropped)
  }

  @Test
  fun liveFramesCountAgainOnceTheReplayIsTaken() {
    mailbox.arm(0)
    send(key = true, catchUp = true)
    repeat(10) { send() }
    mailbox.take()
    repeat(8) { send() }
    assertEquals(0, mailbox.dropped)
    send()
    assertEquals(9, mailbox.dropped)
    assertEquals(10, takeAll().size)
  }

  @Test
  fun theByteLimitHasNoExemption() {
    mailbox.arm(0)
    send(key = true, catchUp = true, bytes = 1 shl 20)
    repeat(12) {
      send(catchUp = true, bytes = 1 shl 20)
      assertTrue(mailbox.bytes <= FrameMailbox.BYTE_LIMIT)
    }
    assertEquals(listOf<Int>(), takeAll())
    assertTrue(mailbox.shouldAskKeyframe)
  }

  @Test
  fun bytesBehindTheFrameCountBecauseTheyStayInMemory() {
    send(key = true, trailing = FrameMailbox.PARK_LIMIT)
    assertEquals(0, mailbox.bytes)
    mailbox.arm(0)
    send(key = true, trailing = FrameMailbox.BYTE_LIMIT)
    assertEquals(listOf<Int>(), takeAll())
  }

  @Test
  fun nothingIsAskedForBeforeArm() {
    send()
    assertFalse(mailbox.shouldAskKeyframe)
    mailbox.arm(0)
    assertTrue(mailbox.shouldAskKeyframe)
  }

  @Test
  fun countsNewSourcesAndBreaksInTheNumbering() {
    mailbox.arm(0)
    send(key = true)
    send()
    seq++
    send(key = true, discontinuity = true)
    assertEquals(listOf(1, 1), listOf(mailbox.seqGaps, mailbox.discontinuities))
  }

  @Test
  fun aPeekedFrameGivesWayToAKeyframe() {
    mailbox.arm(0)
    send(key = true)
    val old = mailbox.peek()!!
    send(key = true)
    assertFalse(mailbox.take(old))
    assertTrue(mailbox.take(mailbox.peek()!!))
    assertNull(mailbox.peek())
  }

  @Test
  fun aKeyframeReplacesWhatWaitsAheadOfIt() {
    mailbox.arm(0)
    send(key = true)
    send()
    send(key = true)
    send()
    assertEquals(listOf(3, 4), takeAll())
  }

  @Test
  fun aLostDecoderKeepsAWaitingKeyframeButNotADelta() {
    mailbox.arm(0)
    send(key = true)
    send()
    mailbox.take()
    mailbox.decoderLost()
    assertEquals(listOf<Int>(), takeAll())
    assertTrue(mailbox.shouldAskKeyframe)
    send(key = true)
    send()
    mailbox.decoderLost()
    assertEquals(listOf(3, 4), takeAll())
  }
}
