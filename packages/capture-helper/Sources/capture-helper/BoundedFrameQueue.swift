import Foundation

/// Bounded pending-frame queue for one framed stdout consumer (broker connection or direct stdout).
///
/// When pending video would exceed `maxBytes`, stale non-key frames are dropped, every window
/// that lost a frame waits for its next keyframe (later deltas are dropped), the caller is told
/// which windows need a forced IDR, and that keyframe carries the discontinuity flag.
/// Not thread-safe; owners serialize access.
struct BoundedFrameQueue {
    static let defaultMaxBytes = 2 * 1024 * 1024

    struct Frame: Equatable {
        let seq: UInt64
        var data: Data
        let windowIndex: UInt8
        let isKeyframe: Bool
    }

    struct EnqueueResult: Equatable {
        /// Sequence number of the accepted frame; nil when the incoming frame was dropped.
        var acceptedSeq: UInt64?
        /// Windows that newly lost frames and need a forced IDR.
        var keyframeRequests: Set<UInt8>
    }

    let maxBytes: Int
    let marksDiscontinuity: Bool
    private(set) var frames: [Frame] = []
    private(set) var pendingBytes = 0
    private(set) var droppedFrames = 0
    private var nextSeq: UInt64 = 0
    private var awaitingKeyframe: Set<UInt8> = []

    init(maxBytes: Int = BoundedFrameQueue.defaultMaxBytes, marksDiscontinuity: Bool) {
        self.maxBytes = maxBytes
        self.marksDiscontinuity = marksDiscontinuity
    }

    mutating func enqueue(_ data: Data, windowIndex: UInt8, isKeyframe: Bool) -> EnqueueResult {
        var requests: Set<UInt8> = []
        if awaitingKeyframe.contains(windowIndex) && !isKeyframe {
            droppedFrames += 1
            return EnqueueResult(acceptedSeq: nil, keyframeRequests: requests)
        }

        var droppedOwnFrame = false
        if pendingBytes + data.count > maxBytes {
            // Stale deltas go first: they are useless once the consumer is this far behind.
            evict(where: { !$0.isKeyframe }, into: &requests)
            if !isKeyframe {
                if awaitingKeyframe.contains(windowIndex) || pendingBytes + data.count > maxBytes {
                    droppedFrames += 1
                    if awaitingKeyframe.insert(windowIndex).inserted { requests.insert(windowIndex) }
                    return EnqueueResult(acceptedSeq: nil, keyframeRequests: requests)
                }
            } else {
                // Still over budget with only keyframes queued: drop the oldest ones.
                // A lone keyframe larger than the budget is still accepted so the stream can recover.
                while pendingBytes + data.count > maxBytes, let oldest = frames.first {
                    frames.removeFirst()
                    pendingBytes -= oldest.data.count
                    droppedFrames += 1
                    if oldest.windowIndex == windowIndex {
                        droppedOwnFrame = true
                    } else if awaitingKeyframe.insert(oldest.windowIndex).inserted {
                        requests.insert(oldest.windowIndex)
                    }
                }
            }
        }

        var payload = data
        let recovered = isKeyframe && awaitingKeyframe.remove(windowIndex) != nil
        if (recovered || droppedOwnFrame) && marksDiscontinuity {
            payload = Self.settingDiscontinuity(payload)
        }
        let seq = nextSeq
        nextSeq &+= 1
        frames.append(Frame(seq: seq, data: payload, windowIndex: windowIndex, isKeyframe: isKeyframe))
        pendingBytes += payload.count
        requests.remove(windowIndex)
        return EnqueueResult(acceptedSeq: seq, keyframeRequests: requests)
    }

    /// Removes and returns queued frames with `seq <= upTo`, oldest first.
    mutating func dequeue(upTo seq: UInt64) -> [Data] {
        var out: [Data] = []
        while let first = frames.first, first.seq <= seq {
            frames.removeFirst()
            pendingBytes -= first.data.count
            out.append(first.data)
        }
        return out
    }

    private mutating func evict(where shouldDrop: (Frame) -> Bool, into requests: inout Set<UInt8>) {
        var kept: [Frame] = []
        kept.reserveCapacity(frames.count)
        for frame in frames {
            if shouldDrop(frame) {
                pendingBytes -= frame.data.count
                droppedFrames += 1
                if awaitingKeyframe.insert(frame.windowIndex).inserted { requests.insert(frame.windowIndex) }
            } else {
                kept.append(frame)
            }
        }
        frames = kept
    }

    static func settingDiscontinuity(_ data: Data) -> Data {
        guard data.count > FramedHeader.flagsOffset else { return data }
        var copy = data
        let index = copy.startIndex + FramedHeader.flagsOffset
        copy[index] |= FrameFlags.discontinuity.rawValue
        return copy
    }
}

/// Thread-safe wrapper that writes frames on a serial queue in order; drains never reorder frames
/// relative to other work submitted to the same queue.
final class BoundedFrameWriter: @unchecked Sendable {
    private let lock = NSLock()
    private var queue: BoundedFrameQueue
    private let writeQueue: DispatchQueue
    private let write: (Data) -> Bool
    private let onWriteFailure: () -> Void
    private let onKeyframeRequest: (Set<UInt8>) -> Void

    init(
        maxBytes: Int = BoundedFrameQueue.defaultMaxBytes,
        marksDiscontinuity: Bool,
        writeQueue: DispatchQueue,
        write: @escaping (Data) -> Bool,
        onWriteFailure: @escaping () -> Void,
        onKeyframeRequest: @escaping (Set<UInt8>) -> Void
    ) {
        self.queue = BoundedFrameQueue(maxBytes: maxBytes, marksDiscontinuity: marksDiscontinuity)
        self.writeQueue = writeQueue
        self.write = write
        self.onWriteFailure = onWriteFailure
        self.onKeyframeRequest = onKeyframeRequest
    }

    func submit(_ data: Data, windowIndex: UInt8, isKeyframe: Bool) {
        let result = lock.withLock { queue.enqueue(data, windowIndex: windowIndex, isKeyframe: isKeyframe) }
        if !result.keyframeRequests.isEmpty {
            onKeyframeRequest(result.keyframeRequests)
        }
        guard let seq = result.acceptedSeq else { return }
        writeQueue.async { [self] in
            let ready = lock.withLock { queue.dequeue(upTo: seq) }
            for frame in ready where !write(frame) {
                onWriteFailure()
                return
            }
        }
    }
}
