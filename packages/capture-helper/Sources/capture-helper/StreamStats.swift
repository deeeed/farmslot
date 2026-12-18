import Foundation

/// Nearest-rank percentile (p in 0...100); nil for no samples.
func percentile(_ samples: [Double], _ p: Double) -> Double? {
    guard !samples.isEmpty else { return nil }
    let sorted = samples.sorted()
    let rank = Int((p / 100 * Double(sorted.count)).rounded(.up))
    return sorted[min(sorted.count - 1, max(0, rank - 1))]
}

/// Per-window crop/encode timing, flushed as a `stats` stderr line every `intervalSeconds`.
struct StreamStatsAccumulator {
    let windowIndex: UInt8
    let intervalSeconds: Double
    private var windowStart: Double?
    private var cropMs: [Double] = []
    private var encodeMs: [Double] = []
    private var frames = 0

    init(windowIndex: UInt8, intervalSeconds: Double = 10) {
        self.windowIndex = windowIndex
        self.intervalSeconds = intervalSeconds
    }

    /// Records one emitted frame; returns the stats event when the interval has elapsed.
    mutating func record(cropMs crop: Double?, encodeMs encode: Double, now: Double) -> [String: Any]? {
        if windowStart == nil { windowStart = now }
        if let crop { cropMs.append(crop) }
        encodeMs.append(encode)
        frames += 1
        guard let start = windowStart, now - start >= intervalSeconds else { return nil }
        let elapsed = now - start
        var event: [String: Any] = [
            "type": "stats",
            "index": Int(windowIndex),
            "fps": round2(Double(frames) / elapsed),
            "frames": frames
        ]
        event["encodeP50Ms"] = percentile(encodeMs, 50).map(round2) ?? NSNull()
        event["encodeP95Ms"] = percentile(encodeMs, 95).map(round2) ?? NSNull()
        event["cropP95Ms"] = percentile(cropMs, 95).map(round2) ?? NSNull()
        windowStart = now
        cropMs.removeAll(keepingCapacity: true)
        encodeMs.removeAll(keepingCapacity: true)
        frames = 0
        return event
    }

    /// Two-decimal JSON number (JSONSerialization prints Doubles with 17 significant digits).
    private func round2(_ value: Double) -> NSDecimalNumber {
        NSDecimalNumber(string: String(format: "%.2f", value))
    }
}
