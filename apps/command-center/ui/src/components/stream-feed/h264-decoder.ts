// H.264 decoder wrapper — decodes Annex B access units via WebCodecs VideoDecoder (ADR-081 §3.5).
// Atomic SPS+PPS reconfiguration on keyframes, generation-tagged callbacks, µs timestamps and a
// decode-queue cap that drops deltas until the next keyframe.

import {
  buildAvcC,
  bytesEqual,
  codecStringFromSps,
  isValidCodedSize,
  nalsToLengthPrefixed,
  parseAccessUnit,
  parseSPSDimensions,
} from './h264-nal.js';

/** More queued chunks than this means the decoder is behind: skip to the next keyframe. */
export const MAX_DECODE_QUEUE = 2;
const NEED_KEYFRAME_MIN_INTERVAL_MS = 1_000;

let instanceSeq = 0;

export interface H264DecoderStats {
  decodedFrames: number;
  droppedDeltas: number;
  decoderErrors: number;
  decoderConfigs: number;
}

export interface H264DecoderCallbacks {
  onFrame(frame: VideoFrame): void;
  onError(err: Error): void;
  /** Throttled: the decoder skipped deltas and needs a fresh IDR. */
  onNeedKeyframe?(): void;
  /** A new decoder generation replaced the old one; frames it produced are stale. */
  onReconfigure?(): void;
}

/** The slice of `VideoDecoder` this wrapper drives; chunks go in as their init dictionaries. */
export interface DecoderHandle {
  readonly state: CodecState;
  readonly decodeQueueSize: number;
  configure(config: VideoDecoderConfig): void;
  decode(chunk: EncodedVideoChunkInit): void;
  close(): void;
}

/** WebCodecs entry points; tests substitute a recording fake (Node has no WebCodecs). */
export interface H264DecoderRuntime {
  createDecoder(init: VideoDecoderInit): DecoderHandle;
  now(): number;
}

function webCodecsDecoder(init: VideoDecoderInit): DecoderHandle {
  const decoder = new VideoDecoder(init);
  return {
    get state() {
      return decoder.state;
    },
    get decodeQueueSize() {
      return decoder.decodeQueueSize;
    },
    configure: (config) => decoder.configure(config),
    decode: (chunk) => decoder.decode(new EncodedVideoChunk(chunk)),
    close: () => decoder.close(),
  };
}

const webCodecsRuntime: H264DecoderRuntime = {
  createDecoder: webCodecsDecoder,
  now: () => performance.now(),
};

export class H264Decoder {
  private _decoder: DecoderHandle | null = null;
  private _generation = 0;
  private _sps: Uint8Array | null = null;
  private _pps: Uint8Array | null = null;
  private _awaitingKeyframe = true;
  private _lastNeedKeyframeAt = Number.NEGATIVE_INFINITY;
  private _instanceId = ++instanceSeq;
  private _closed = false;
  readonly stats: H264DecoderStats = {
    decodedFrames: 0,
    droppedDeltas: 0,
    decoderErrors: 0,
    decoderConfigs: 0,
  };

  constructor(
    private readonly _callbacks: H264DecoderCallbacks,
    private readonly _runtime: H264DecoderRuntime = webCodecsRuntime,
  ) {
    this._log('created');
  }

  static isSupported(): boolean {
    return typeof VideoDecoder !== 'undefined';
  }

  get generation(): number {
    return this._generation;
  }

  /** `timestampUs` is the capture pts in microseconds (EncodedVideoChunk.timestamp).
   *  `catchUp` marks a gateway GOP replay: its deltas are one keyframe chain, so the queue cap
   *  must not drop them mid-burst. */
  decode(data: Uint8Array, timestampUs: number, keyFrame: boolean, catchUp = false): void {
    if (this._closed) return;
    const unit = parseAccessUnit(data);
    if (
      keyFrame &&
      unit.sps &&
      unit.pps &&
      !(bytesEqual(unit.sps, this._sps) && bytesEqual(unit.pps, this._pps)) &&
      !this._configure(unit.sps, unit.pps)
    ) {
      return;
    }
    const decoder = this._decoder;
    if (!decoder || decoder.state !== 'configured' || unit.frameNals.length === 0) {
      if (!keyFrame) this.stats.droppedDeltas++;
      return;
    }
    const queueOverflow = !catchUp && decoder.decodeQueueSize > MAX_DECODE_QUEUE;
    if (!keyFrame && (this._awaitingKeyframe || queueOverflow)) {
      this.stats.droppedDeltas++;
      if (!this._awaitingKeyframe) {
        this._awaitingKeyframe = true;
        this._needKeyframe();
      }
      return;
    }
    try {
      decoder.decode({
        type: keyFrame ? 'key' : 'delta',
        timestamp: timestampUs,
        data: nalsToLengthPrefixed(unit.frameNals),
      });
      if (keyFrame) this._awaitingKeyframe = false;
    } catch (err) {
      this._fail(err instanceof Error ? err : new Error(String(err)));
    }
  }

  close(): void {
    if (this._closed) return;
    this._closed = true;
    this._log('close');
    this._closeDecoder();
  }

  /** Replace the decoder for a new (SPS, PPS) pair; the caller decodes the IDR right after. */
  private _configure(sps: Uint8Array, pps: Uint8Array): boolean {
    const size = parseSPSDimensions(sps);
    if (!size || !isValidCodedSize(size)) {
      this._log('reject-sps', size ? `${size.width}x${size.height}` : 'unparseable');
      return false;
    }
    const generation = ++this._generation;
    this._closeDecoder();
    this._callbacks.onReconfigure?.();
    const codec = codecStringFromSps(sps);
    const decoder = this._runtime.createDecoder({
      output: (frame: VideoFrame) => {
        if (generation !== this._generation || this._closed) {
          frame.close();
          return;
        }
        this.stats.decodedFrames++;
        this._callbacks.onFrame(frame);
      },
      error: (err: DOMException) => {
        if (generation !== this._generation || this._closed) return;
        this._fail(new Error(`VideoDecoder error: ${err.message}`));
      },
    });
    decoder.configure({
      codec,
      codedWidth: size.width,
      codedHeight: size.height,
      description: buildAvcC(sps, pps),
      optimizeForLatency: true,
    });
    this._decoder = decoder;
    this._sps = sps.slice();
    this._pps = pps.slice();
    this._awaitingKeyframe = true;
    this.stats.decoderConfigs++;
    this._log('configure', `gen=${generation} ${size.width}x${size.height} codec=${codec}`);
    return true;
  }

  /** A failed decoder is dropped; the next keyframe carrying SPS+PPS builds a fresh one. */
  private _fail(err: Error): void {
    this.stats.decoderErrors++;
    this._log('decoder-error', err.message);
    this._generation++;
    this._closeDecoder();
    this._sps = null;
    this._pps = null;
    this._awaitingKeyframe = true;
    this._callbacks.onError(err);
    this._needKeyframe();
  }

  private _needKeyframe(): void {
    const now = this._runtime.now();
    if (now - this._lastNeedKeyframeAt < NEED_KEYFRAME_MIN_INTERVAL_MS) return;
    this._lastNeedKeyframeAt = now;
    this._callbacks.onNeedKeyframe?.();
  }

  private _closeDecoder(): void {
    const decoder = this._decoder;
    this._decoder = null;
    if (decoder && decoder.state !== 'closed') decoder.close();
  }

  private _log(action: string, detail?: string) {
    const parts = [`[h264-decoder #${this._instanceId}] ${action}`];
    if (detail) parts.push(detail);
    console.log(parts.join(' '));
  }
}
