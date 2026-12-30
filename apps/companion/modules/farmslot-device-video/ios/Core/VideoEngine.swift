import AVFoundation
import Foundation

/// What the operator is looking at. A change in any part takes a new layer and a confirmation.
struct PictureIdentity: Equatable {
  let captureGen: Int
  let geomGen: Int
  let geometryTrusted: Bool
  let width: Int
  let height: Int
}

enum VideoEvent {
  case painted(PictureIdentity)
  case inputSuspended
  case progress([String: Any])
  case needKeyframe
  case decodeError(message: String, code: Int)
}

/// `decodeError` codes that end the native attempt. Platform codes are zero or negative.
/// `NativePlayerFailure` in `index.ts` mirrors them.
enum PlayerFailure: Int {
  case truncatedMessage = 1
  case nothingPainted = 2
  case unconfirmedPicture = 3
}

/// Decodes one resource's frames and shows them. One serial queue owns the decoder and all state
/// below it; the socket's thread only fills the mailbox.
@available(iOS 17.4, macOS 14.4, *)
final class VideoEngine: @unchecked Sendable {
  private struct Picture {
    let buffer: CVPixelBuffer
    let identity: PictureIdentity
    let item: QueuedFrame
  }

  /// The gateway ignores a request within a second of the last, so stay clear of timer jitter.
  private static let keyframeInterval: TimeInterval = 1.05
  private static let confirmationTries = 3
  private static let paintDeadline: TimeInterval = 3

  let queue = DispatchQueue(label: "net.siteed.farmslot.device-video", qos: .userInteractive)
  let display = LayerDisplay()
  private let emit: (VideoEvent) -> Void

  private let lock = NSLock()
  private var mailbox = FrameMailbox()
  private var drainQueued = false

  private var decoder: H264Decoder?
  /// Every decoder has its own; a callback from an older one is ignored.
  private var epoch = 0
  private var stats = PlayerStats(at: now())
  private var timer: DispatchSourceTimer?
  private var stopped = false
  private var active = true
  private var askedAt = -keyframeInterval

  private var hosted = false
  /// Kept so that a view that appears late, or again, has something to show.
  private var newest: Picture?
  private var identity: PictureIdentity?
  private var token = 0
  private var renderer: AVSampleBufferVideoRenderer?
  private var confirmed = false
  private var suspended = true
  /// The first keyframe decoded since a picture was last shown.
  private var unshownSince: TimeInterval?

  init(emit: @escaping (VideoEvent) -> Void) {
    self.emit = emit
    display.onHosted = { [weak self] hosted in self?.onQueue { $0.hostChanged(hosted) } }
    display.onAttached = { [weak self] token, renderer in
      self?.onQueue { $0.attached(token, renderer) }
    }
    display.onReady = { [weak self] token in self?.onQueue { $0.ready(token) } }
  }

  /// Any thread. Accepts this resource's frames, starting with any that arrived early.
  func arm(_ resourceIndex: Int) {
    lock.withLock { mailbox.arm(resourceIndex) }
    onQueue {
      $0.startTimer()
      $0.drain()
    }
  }

  /// The socket's queue, in order.
  func receive(_ message: Data) {
    let frame: StreamFrame?
    do { frame = try StreamFrame.parse(message) } catch {
      return onQueue { $0.fail(.truncatedMessage, "The gateway sent a truncated video frame") }
    }
    guard let frame else { return }
    let schedule = lock.withLock {
      mailbox.receive(frame, at: now())
      defer { drainQueued = true }
      return !drainQueued
    }
    if schedule { onQueue { $0.drain() } }
  }

  /// Off while the app cannot use the decoder. Errors that causes are not the video's.
  func setActive(_ active: Bool) {
    onQueue {
      guard $0.active != active else { return }
      $0.active = active
      if active { $0.drain() } else { $0.dropDecoder() }
    }
  }

  func stop() {
    onQueue { engine in
      engine.stopped = true
      engine.timer?.cancel()
      engine.timer = nil
      engine.dropDecoder()
      engine.newest = nil
      engine.renderer = nil
      engine.lock.withLock { engine.mailbox.clear() }
    }
    DispatchQueue.main.async { [display] in MainActor.assumeIsolated { display.detach() } }
  }

  private func onQueue(_ work: @escaping (VideoEngine) -> Void) {
    queue.async { [weak self] in
      guard let self, !self.stopped else { return }
      work(self)
    }
  }

  // MARK: Decoding

  private func drain() {
    lock.withLock { drainQueued = false }
    while active, !stopped, let item = lock.withLock({ mailbox.take() }) {
      stats.arrived(item)
      item.frame.payload.withUnsafeBytes { decode(item, $0) }
    }
    askIfStarved()
  }

  private func decode(_ item: QueuedFrame, _ payload: UnsafeRawBufferPointer) {
    let unit = AccessUnit(payload)
    do {
      if item.frame.keyFrame { try configure(for: item, unit, payload) }
      guard let decoder else { return lock.withLock { mailbox.decoderLost() } }
      guard !unit.units.isEmpty else {
        // Later frames may need the picture this message should have had.
        guard unit.sps != nil || unit.pps != nil else {
          throw DecoderError(message: "A video frame has no picture", code: 0)
        }
        return lock.withLock { mailbox.finished(item) }
      }
      if item.frame.keyFrame, unshownSince == nil { unshownSince = now() }
      let mine = epoch
      let submittedAt = now()
      try decoder.decode(unit, in: payload, keyFrame: item.frame.keyFrame) { [weak self] output in
        let took = now() - submittedAt
        self?.onQueue { $0.decoded(item, output, epoch: mine, took: took) }
      }
    } catch { decodeFailed(error) }
  }

  /// Rebuilds only when a keyframe carries both parameter sets and either one changed.
  private func configure(
    for item: QueuedFrame, _ unit: AccessUnit, _ payload: UnsafeRawBufferPointer
  ) throws {
    guard let sps = unit.sps.map({ Data(payload[$0]) }), let pps = unit.pps.map({ Data(payload[$0]) }),
      sps != decoder?.sps || pps != decoder?.pps
    else { return }
    let next = try H264Decoder(sps: sps, pps: pps)
    epoch += 1
    decoder = next
    lock.withLock { mailbox.decoderReplaced(for: item) }
  }

  private func decoded(_ item: QueuedFrame, _ output: H264Decoder.Output, epoch: Int, took: TimeInterval) {
    guard epoch == self.epoch else { return }
    lock.withLock { mailbox.finished(item) }
    guard output.status == noErr else {
      return decodeFailed(
        DecoderError(message: "Decoding a frame failed (\(output.status))", code: Int(output.status)))
    }
    stats.decoded(in: took)
    if let buffer = output.picture {
      let size = CVImageBufferGetCleanRect(buffer).size
      let frame = item.frame
      show(
        Picture(
          buffer: buffer,
          identity: PictureIdentity(
            captureGen: frame.captureGen, geomGen: frame.geomGen,
            geometryTrusted: frame.geometryTrusted, width: Int(size.width),
            height: Int(size.height)),
          item: item))
    }
    askIfStarved()
  }

  private func decodeFailed(_ error: Error) {
    dropDecoder()
    guard active else { return }
    let failure = error as? DecoderError
    emit(.decodeError(message: failure?.message ?? "\(error)", code: failure?.code ?? 0))
    askIfStarved()
  }

  private func dropDecoder() {
    epoch += 1
    decoder = nil
    lock.withLock { mailbox.decoderLost() }
  }

  private func askIfStarved() {
    if active, lock.withLock({ mailbox.shouldAskKeyframe }) { askKeyframe() }
  }

  /// The gateway answers one request a second; the timer repeats one that came too early.
  private func askKeyframe() {
    guard now() - askedAt >= Self.keyframeInterval else { return }
    askedAt = now()
    emit(.needKeyframe)
  }

  // MARK: Display

  private func show(_ picture: Picture) {
    newest = picture
    guard hosted else { return }
    guard picture.identity == identity else { return beginSwitch(picture) }
    guard let renderer else { return }
    guard !renderer.requiresFlushToResumeDecoding, renderer.status != .failed else {
      renderer.flush()
      suspendInput()
      identity = nil
      return dropDecoder()
    }
    enqueue(picture, on: renderer)
  }

  /// Touches stop before the new picture can appear, and resume when its own layer confirms it.
  private func beginSwitch(_ picture: Picture) {
    suspendInput()
    guard let sample = makeDisplaySample(picture.buffer) else { return }
    token += 1
    identity = picture.identity
    renderer = nil
    confirmed = false
    display.swap(to: sample, token: token)
    awaitConfirmation(token, triesLeft: Self.confirmationTries)
    shown(picture)
  }

  private func attached(_ token: Int, _ renderer: AVSampleBufferVideoRenderer) {
    guard token == self.token, hosted else { return }
    self.renderer = renderer
    // Frames decoded during the switch; when there were none this shows the same one again.
    if let newest, newest.identity == identity, let sample = makeDisplaySample(newest.buffer) {
      renderer.enqueue(sample)
    }
  }

  private func enqueue(_ picture: Picture, on renderer: AVSampleBufferVideoRenderer) {
    guard let sample = makeDisplaySample(picture.buffer) else { return }
    renderer.enqueue(sample)
    shown(picture)
  }

  private func shown(_ picture: Picture) {
    unshownSince = nil
    stats.painted(after: picture.item.replay ? nil : now() - picture.item.receivedAt)
  }

  private func ready(_ token: Int) {
    guard token == self.token, !confirmed, let identity else { return }
    confirmed = true
    suspended = false
    emit(.painted(identity))
  }

  /// A later frame of the same picture can bring the confirmation, so ask for one.
  private func awaitConfirmation(_ token: Int, triesLeft: Int) {
    queue.asyncAfter(deadline: .now() + Self.keyframeInterval) { [weak self] in
      guard let self, !self.stopped, token == self.token, !self.confirmed else { return }
      guard self.active else { return self.awaitConfirmation(token, triesLeft: triesLeft) }
      guard triesLeft > 0 else {
        return self.fail(.unconfirmedPicture, "The screen did not confirm the new picture")
      }
      self.askKeyframe()
      self.awaitConfirmation(token, triesLeft: triesLeft - 1)
    }
  }

  private func hostChanged(_ hosted: Bool) {
    self.hosted = hosted
    token += 1
    identity = nil
    renderer = nil
    unshownSince = nil
    suspendInput()
    if hosted, let newest { show(newest) }
  }

  private func suspendInput() {
    guard !suspended else { return }
    suspended = true
    emit(.inputSuspended)
  }

  private func makeDisplaySample(_ buffer: CVPixelBuffer) -> CMSampleBuffer? {
    var format: CMVideoFormatDescription?
    CMVideoFormatDescriptionCreateForImageBuffer(
      allocator: nil, imageBuffer: buffer, formatDescriptionOut: &format)
    guard let format else { return nil }
    var timing = CMSampleTimingInfo(
      duration: .invalid, presentationTimeStamp: .invalid, decodeTimeStamp: .invalid)
    var sample: CMSampleBuffer?
    CMSampleBufferCreateReadyWithImageBuffer(
      allocator: nil, imageBuffer: buffer, formatDescription: format, sampleTiming: &timing,
      sampleBufferOut: &sample)
    sample?.setAttachment(kCMSampleAttachmentKey_DisplayImmediately)
    return sample
  }

  // MARK: Once a second

  private func startTimer() {
    guard timer == nil else { return }
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + 1, repeating: 1, leeway: .milliseconds(50))
    timer.setEventHandler { [weak self] in self?.tick() }
    timer.resume()
    self.timer = timer
  }

  private func tick() {
    emit(.progress(lock.withLock { stats.report(at: now(), mailbox) }))
    guard active, hosted else { return }
    askIfStarved()
    if let unshownSince, now() - unshownSince >= Self.paintDeadline {
      fail(.nothingPainted, "No picture appeared within 3 s of a keyframe")
    }
  }

  private func fail(_ failure: PlayerFailure, _ message: String) {
    stopped = true
    timer?.cancel()
    timer = nil
    dropDecoder()
    emit(.decodeError(message: message, code: failure.rawValue))
  }
}

/// Monotonic seconds, as `QueuedFrame.receivedAt`.
func now() -> TimeInterval { CACurrentMediaTime() }
