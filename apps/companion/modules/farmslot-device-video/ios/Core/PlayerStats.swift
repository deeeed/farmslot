import Foundation

/// Counts since the attempt began, and timings for the current second.
struct PlayerStats {
  private(set) var decoded = 0
  private(set) var painted = 0
  private var paintedBefore = 0
  private var reportedAt: TimeInterval
  private var decodeMs: [Double] = []
  private var presentMs: [Double] = []
  private var delayMs: [Double] = []
  /// Both clocks start anywhere, so only the change above the smallest difference means something.
  private var smallestDelay: Double?

  init(at now: TimeInterval) { reportedAt = now }

  mutating func arrived(_ item: QueuedFrame) {
    // A replay was captured long before it was sent.
    guard !item.replay else { return }
    let delay = item.receivedAt * 1000 - Double(item.frame.capturePtsUs) / 1000
    let smallest = min(smallestDelay ?? delay, delay)
    smallestDelay = smallest
    delayMs.append(delay - smallest)
  }

  mutating func decoded(in seconds: TimeInterval) {
    decoded += 1
    decodeMs.append(seconds * 1000)
  }

  /// Nil for a replayed frame, whose wait says nothing about the display.
  mutating func painted(after seconds: TimeInterval?) {
    painted += 1
    if let seconds { presentMs.append(seconds * 1000) }
  }

  mutating func report(at now: TimeInterval, _ mailbox: FrameMailbox) -> [String: Any] {
    let elapsed = max(now - reportedAt, 0.001)
    defer {
      reportedAt = now
      paintedBefore = painted
      decodeMs = []
      presentMs = []
      delayMs = []
    }
    return [
      "received": mailbox.received,
      "decoded": decoded,
      "painted": painted,
      "dropped": mailbox.dropped,
      "discontinuities": mailbox.discontinuities,
      "seqGaps": mailbox.seqGaps,
      "fps": Int((Double(painted - paintedBefore) / elapsed).rounded()),
      "decodeP95Ms": Self.p95(decodeMs),
      "receiveToPresentP95Ms": Self.p95(presentMs),
      "networkDelayP95Ms": Self.p95(delayMs),
    ]
  }

  /// Zero for a second without samples.
  static func p95(_ values: [Double]) -> Double {
    guard !values.isEmpty else { return 0 }
    let rank = Int((Double(values.count) * 0.95).rounded(.up)) - 1
    return (values.sorted()[rank] * 100).rounded() / 100
  }
}
