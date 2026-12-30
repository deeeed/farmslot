import Foundation

struct QueuedFrame {
  let frame: StreamFrame
  /// Monotonic seconds.
  let receivedAt: TimeInterval
  /// From the gateway's replay or the park.
  let replay: Bool
  /// A replay, or a live frame stuck behind one: decoded in full, outside the backlog count.
  let exempt: Bool

  var cost: Int { frame.messageBytes }
}

/// What waits between the socket and the decoder. It never drops a delta that later ones need and
/// then goes on: after a loss it admits nothing until the next keyframe.
struct FrameMailbox {
  static let backlogLimit = 8
  static let byteLimit = 8 * 1024 * 1024
  static let parkLimit = 4 * 1024 * 1024

  private(set) var received = 0
  private(set) var dropped = 0
  /// Keyframes that start a new source, and breaks in the gateway's numbering.
  private(set) var discontinuities = 0
  private(set) var seqGaps = 0
  private var lastSeq: Int?
  private(set) var bytes = 0
  private var queue: [QueuedFrame] = []
  private var parked: [QueuedFrame] = []
  private var resourceIndex: Int?
  /// Live frames the decoder holds.
  private var decoding = 0
  /// Queued frames the backlog count leaves out, and how many of those are replays themselves.
  private var exempt = 0
  private var replays = 0
  private var needsKey = true
  /// Something was lost, so waiting quietly will not bring the picture back.
  private var starved = false

  /// True once the decoder has caught up: a keyframe asked for earlier would only queue again.
  /// Until `arm` there is no subscription to ask through.
  var shouldAskKeyframe: Bool {
    resourceIndex != nil && needsKey && starved && queue.isEmpty && decoding == 0
  }

  mutating func receive(_ frame: StreamFrame, at now: TimeInterval) {
    guard let resourceIndex else { return park(frame, at: now) }
    guard frame.resourceIndex == resourceIndex else { return }
    count(frame)
    admit(frame, at: now, replay: frame.catchUp)
  }

  /// Accepts this resource's frames, starting with any that arrived early.
  mutating func arm(_ index: Int) {
    guard resourceIndex == nil else { return }
    resourceIndex = index
    let early = parked
    parked = []
    bytes = 0
    for item in early where item.frame.resourceIndex == index {
      count(item.frame)
      admit(item.frame, at: item.receivedAt, replay: true)
    }
  }

  mutating func take() -> QueuedFrame? {
    guard !queue.isEmpty else { return nil }
    let next = queue.removeFirst()
    bytes -= next.cost
    if next.exempt { exempt -= 1 } else { decoding += 1 }
    if next.replay { replays -= 1 }
    return next
  }

  /// The decoder is done with a frame `take` returned.
  mutating func finished(_ item: QueuedFrame) {
    if !item.exempt { decoding = max(0, decoding - 1) }
  }

  /// A new decoder holds nothing yet, except the keyframe that made it.
  mutating func decoderReplaced(for item: QueuedFrame) {
    decoding = item.exempt ? 0 : 1
  }

  /// The decoder is gone, and with it every frame it held. A waiting keyframe can start the next.
  mutating func decoderLost() {
    decoding = 0
    starved = true
    if queue.first?.frame.keyFrame != true { loseAll() }
  }

  mutating func clear() {
    queue = []
    parked = []
    bytes = 0
    exempt = 0
    replays = 0
  }

  /// For diagnostics only: TCP keeps the order, and a replay repeats old numbers.
  private mutating func count(_ frame: StreamFrame) {
    received += 1
    if frame.discontinuity { discontinuities += 1 }
    if frame.catchUp { return }
    if let lastSeq, frame.seq != (lastSeq + 1) & 0xFFFF { seqGaps += 1 }
    lastSeq = frame.seq
  }

  private mutating func admit(_ frame: StreamFrame, at now: TimeInterval, replay: Bool) {
    if frame.keyFrame {
      dropped += queue.count
      clear()
      needsKey = false
      starved = false
    } else if needsKey {
      dropped += 1
      starved = true
      return
    }
    let item = QueuedFrame(
      frame: frame, receivedAt: now, replay: replay, exempt: replay || replays > 0)
    guard bytes + item.cost <= Self.byteLimit else {
      dropped += 1
      return loseAll()
    }
    if !item.exempt, !frame.keyFrame, decoding + queue.count - exempt >= Self.backlogLimit {
      dropped += 1
      return loseDeltas()
    }
    if item.exempt { exempt += 1 }
    if replay { replays += 1 }
    bytes += item.cost
    queue.append(item)
  }

  private mutating func loseAll() {
    dropped += queue.count
    clear()
    needsKey = true
    starved = true
  }

  private mutating func loseDeltas() {
    let kept = queue.filter { $0.exempt || $0.frame.keyFrame }
    dropped += queue.count - kept.count
    queue = kept
    bytes = kept.reduce(0) { $0 + $1.cost }
    needsKey = true
    starved = true
  }

  /// Until `arm` names the resource, keep each one's latest keyframe and what follows it.
  private mutating func park(_ frame: StreamFrame, at now: TimeInterval) {
    let index = frame.resourceIndex
    if frame.keyFrame {
      parked.removeAll { $0.frame.resourceIndex == index }
      bytes = parked.reduce(0) { $0 + $1.cost }
    } else if !parked.contains(where: { $0.frame.resourceIndex == index }) {
      starved = true
      return
    }
    let item = QueuedFrame(frame: frame, receivedAt: now, replay: true, exempt: true)
    guard bytes + item.cost <= Self.parkLimit else {
      parked = []
      bytes = 0
      starved = true
      return
    }
    bytes += item.cost
    parked.append(item)
  }
}
