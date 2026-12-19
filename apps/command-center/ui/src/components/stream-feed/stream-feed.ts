// <stream-feed> — renders H.264 screen stream to canvas via WebCodecs

import { html, LitElement } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  Events,
  Methods,
  type ScreenStreamTier,
  type StreamSubscribeResult,
  type StreamTierChangedPayload,
} from '@farmslot/protocol';

import type { MockH264Source } from '../../dev/mock-h264-source.js';
import { type ConnectionState, gateway } from '../../gateway-client.js';

import { decodeStreamFrame } from './binary-codec.js';
import {
  enqueueFeedOp,
  type FeedCoordinatorEntry,
  getFeedCoordinator,
  type StreamTarget,
  streamTargetParams,
} from './feed-coordinator.js';
import { H264Decoder } from './h264-decoder.js';
import { type PaintedFrame, PaintedFrameTracker } from './painted-frame.js';
import { streamFeedStyles } from './stream-feed.styles.js';

let instanceSeq = 0;
const STREAM_SUBSCRIBE_TIMEOUT_MS = 90_000;

/** Bench/CDP telemetry (ADR-081): presented = painted to the canvas in `_drawFrame()`. */
export interface StreamFeedStats {
  presentedFps: number;
  presentedFrames: number;
  decodedFrames: number;
  droppedDeltas: number;
  decoderErrors: number;
  decoderConfigs: number;
  ttffMs: number | null;
  lastWidth: number;
  lastHeight: number;
  effectiveTier: ScreenStreamTier | null;
  protocolVersion: number | null;
}

export interface StreamPauseChangeDetail {
  paused: boolean;
  slotId: string;
  resourceId: string;
}

@customElement('stream-feed')
export class StreamFeed extends LitElement {
  @property() slotId = '';
  @property() platform: 'ios' | 'android' | 'chrome-extension' | '' = '';
  @property() resourceId = '';
  @property({ type: Number }) resourceIndex = -1; // -1 = accept all frames (backward compat)
  @property({ attribute: false }) mockSource?: MockH264Source;
  @property({ type: Boolean }) paused = false;
  @property() tier: ScreenStreamTier = 'grid';
  /** The host draws its own HUD and controls around the picture. */
  @property({ type: Boolean, reflect: true }) chromeless = false;

  @state() private _width = 0;
  @state() private _height = 0;
  @state() private _fps = 0;
  @state() private _frameCount = 0;
  @state() private _error = '';
  @state() private _infoNotice = '';
  @state() private _effectiveTier: ScreenStreamTier | null = null;
  private readonly _painted = new PaintedFrameTracker();
  private _protocolVersion: number | null = null;
  private _ttffMs: number | null = null;
  private _subscribeStartedAt = 0;
  private _unsubTierChanged: (() => void) | null = null;

  private _decoder: H264Decoder | null = null;
  private _canvas: HTMLCanvasElement | null = null;
  private _ctx: CanvasRenderingContext2D | null = null;
  private _resizeObserver: ResizeObserver | null = null;
  private _pendingFrame: VideoFrame | null = null;
  private _rafId = 0;
  private _instanceId = ++instanceSeq;
  private _fpsTimestamps: number[] = [];
  private _fpsInterval: ReturnType<typeof setInterval> | null = null;
  private _boundOnChunk: ((data: Uint8Array, keyFrame: boolean, timestamp: number) => void) | null =
    null;
  private _unsubBinary: (() => void) | null = null;
  private _unsubConnection: (() => void) | null = null;
  private _subscribed = false;
  private _subscriptionReady = false;
  private _retryTimer: ReturnType<typeof setTimeout> | null = null;
  private _supported = false;
  private _firstUpdateComplete = false;
  private _disposed = false;
  private _subscribeGeneration = 0;
  private _subscribedTarget: StreamTarget | null = null;
  private _subscribedCoord: { coord: FeedCoordinatorEntry; opSeq: number } | null = null;

  private _log(action: string, detail?: string) {
    const parts = [`[stream-feed #${this._instanceId}] ${action}`];
    if (this.slotId) parts.push(`slot=${this.slotId}`);
    if (detail) parts.push(detail);
    console.log(parts.join(' '));
  }

  static styles = streamFeedStyles;

  connectedCallback() {
    super.connectedCallback();
    this._disposed = false;
    this._unsubConnection = gateway.onConnectionChange((state) => this._connectionChanged(state));
    this._log('connectedCallback');
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._log('disconnectedCallback');
    this._dispose();
  }

  firstUpdated() {
    this._canvas = this.shadowRoot!.querySelector('canvas');
    if (this._canvas) {
      this._ctx = this._canvas.getContext('2d', { desynchronized: true, alpha: false });
    }

    if (!H264Decoder.isSupported()) {
      this._error = 'WebCodecs not supported — use Chrome or Edge';
      return;
    }

    this._supported = true;
    this._setupResizeObserver();
    this._startFpsCounter();

    if (this.mockSource) {
      this._setupDecoder();
      this._setupMockSource();
      return;
    }

    if (!this.paused) {
      this._setupDecoder();
      this._subscribeGateway();
    }
  }

  updated(changed: Map<string, unknown>) {
    if (!this._firstUpdateComplete) {
      this._firstUpdateComplete = true;
      return;
    }
    if (!this._supported) return;

    if (changed.has('mockSource') && this.mockSource) {
      if (!this._decoder) this._setupDecoder();
      this._setupMockSource();
    }
    if (this.mockSource) return;

    const targetChanged =
      changed.has('slotId') || changed.has('platform') || changed.has('resourceId');
    const pausedChanged = changed.has('paused');

    if (targetChanged) {
      this._unsubscribeGateway();
      this._frameCount = 0;
      this._error = '';
      this._infoNotice = '';
      if (!this.paused) {
        this._setupDecoder();
        this._subscribeGateway();
      } else {
        this._decoder?.close();
        this._decoder = null;
      }
    } else if (changed.has('tier') && this._subscriptionReady) {
      this._resubscribeTier();
    } else if (pausedChanged) {
      if (this.paused) {
        this._unsubscribeGateway();
        this._log('paused (unsubscribed)');
      } else {
        this._error = '';
        this._infoNotice = '';
        this._setupDecoder(); // fresh decoder — needs keyframe after resubscribe
        this._subscribeGateway();
        this._log('resumed (resubscribed)');
      }
    }
  }

  private _setupDecoder() {
    this._decoder?.close();
    this._decoder = new H264Decoder({
      onFrame: (frame) => this._onVideoFrame(frame),
      onError: (err) => {
        this._log('decoder-error', err.message);
        this._error = err.message;
      },
      onNeedKeyframe: () => this._requestKeyframe(),
      onReconfigure: () => {
        this._pendingFrame?.close();
        this._pendingFrame = null;
      },
    });
  }

  /** Throttled by the decoder; the gateway also budgets 1/s per viewer. */
  private _requestKeyframe() {
    if (!this._subscriptionReady || !this._subscribedTarget) return;
    gateway
      .request(Methods.STREAM_REQUEST_IDR, streamTargetParams(this._subscribedTarget))
      .catch((err: unknown) => this._log('request-idr-failed', String(err)));
  }

  get streamStats(): StreamFeedStats {
    const decoder = this._decoder?.stats;
    return {
      presentedFps: this._fps,
      presentedFrames: this._frameCount,
      decodedFrames: decoder?.decodedFrames ?? 0,
      droppedDeltas: decoder?.droppedDeltas ?? 0,
      decoderErrors: decoder?.decoderErrors ?? 0,
      decoderConfigs: decoder?.decoderConfigs ?? 0,
      ttffMs: this._ttffMs,
      lastWidth: this._width,
      lastHeight: this._height,
      effectiveTier: this._effectiveTier,
      protocolVersion: this._protocolVersion,
    };
  }

  /** Null until a frame of the current subscription is on the canvas. */
  get paintedFrame(): PaintedFrame | null {
    return this._painted.current;
  }

  /** `performance.now()` of the last paint, 0 when nothing is painted. */
  get paintedAt(): number {
    return this._painted.paintedAt;
  }

  /** The element box the picture is contained in, for `pointerToVideoFraction`. */
  get pictureBox(): DOMRect | null {
    return this._canvas?.getBoundingClientRect() ?? null;
  }

  private _paintedChanged() {
    this.dispatchEvent(new CustomEvent('stream-painted-change', { bubbles: true, composed: true }));
  }

  private _setupMockSource() {
    if (!this.mockSource || !this._decoder) return;

    // Wire mock source's onChunk to our decoder
    this._boundOnChunk = (data: Uint8Array, keyFrame: boolean, timestamp: number) => {
      if (!this._decoder) return;
      this._decoder.decode(data, timestamp, keyFrame);
    };

    // The mock source calls onChunk from its constructor options,
    // so we need to create a new source or monkey-patch the callback.
    // Since MockH264Source takes onChunk in constructor, the dev harness
    // passes it and we set up the wiring there. Here we just store the ref.
    this._log('mock-source-wired');
  }

  private _onVideoFrame(frame: VideoFrame) {
    if (this._error) {
      this._error = '';
    }
    if (this._infoNotice) {
      this._infoNotice = '';
    }
    // Track dimensions
    if (frame.displayWidth !== this._width || frame.displayHeight !== this._height) {
      this._width = frame.displayWidth;
      this._height = frame.displayHeight;
      if (this._canvas) {
        this._canvas.width = frame.displayWidth;
        this._canvas.height = frame.displayHeight;
      }
    }

    // Close previous pending frame (prevent GPU memory leak)
    if (this._pendingFrame) {
      this._pendingFrame.close();
    }
    this._pendingFrame = frame;

    // Schedule draw on next animation frame (drop intermediate frames)
    if (!this._rafId) {
      this._rafId = requestAnimationFrame(() => this._drawFrame());
    }
  }

  private _drawFrame() {
    this._rafId = 0;
    const frame = this._pendingFrame;
    if (!frame || !this._ctx || !this._canvas) {
      if (frame) frame.close();
      this._pendingFrame = null;
      return;
    }

    this._ctx.drawImage(frame, 0, 0, this._canvas.width, this._canvas.height);
    const { timestamp, displayWidth, displayHeight } = frame;
    frame.close();
    this._pendingFrame = null;
    const now = performance.now();
    if (this._painted.painted(timestamp, displayWidth, displayHeight, now)) this._paintedChanged();
    this._fpsTimestamps.push(now);
    this._frameCount++;
    if (this._ttffMs === null && this._subscribeStartedAt > 0) {
      this._ttffMs = Math.round(now - this._subscribeStartedAt);
    }
  }

  private _setupResizeObserver() {
    const wrap = this.shadowRoot!.querySelector('.canvas-wrap');
    if (!wrap) return;

    this._resizeObserver = new ResizeObserver(() => {
      // Canvas aspect ratio is managed by CSS object-fit
    });
    this._resizeObserver.observe(wrap);
  }

  private _startFpsCounter() {
    this._fpsInterval = setInterval(() => {
      const now = performance.now();
      // Keep only last second of timestamps
      this._fpsTimestamps = this._fpsTimestamps.filter((t) => now - t < 1000);
      this._fps = this._fpsTimestamps.length;
    }, 500);
  }

  private _togglePause() {
    const nextPaused = !this.paused;
    this.paused = nextPaused;
    this.dispatchEvent(
      new CustomEvent<StreamPauseChangeDetail>('stream-pause-change', {
        detail: {
          paused: nextPaused,
          slotId: this.slotId,
          resourceId: this.resourceId,
        },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private _snapshot() {
    if (!this._canvas) return;
    this._canvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `stream-${this.slotId || 'snapshot'}-${Date.now()}.png`;
      a.click();
      URL.revokeObjectURL(url);
    }, 'image/png');
  }

  private _dispose() {
    this._disposed = true;
    this._unsubConnection?.();
    this._unsubConnection = null;
    this._unsubscribeGateway();
    if (this._rafId) {
      cancelAnimationFrame(this._rafId);
      this._rafId = 0;
    }
    if (this._pendingFrame) {
      this._pendingFrame.close();
      this._pendingFrame = null;
    }
    this._decoder?.close();
    this._decoder = null;
    this._resizeObserver?.disconnect();
    this._resizeObserver = null;
    if (this._fpsInterval) {
      clearInterval(this._fpsInterval);
      this._fpsInterval = null;
    }
  }

  private _subscribeGateway() {
    if (this._subscribed || this.paused || this._disposed || !this.slotId || this.mockSource) {
      return;
    }
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
    const generation = ++this._subscribeGeneration;
    const target: StreamTarget = {
      slotId: this.slotId,
      platform: this.platform,
      resourceId: this.resourceId,
    };
    const coord = getFeedCoordinator(gateway, target);
    const opSeq = ++coord.seq;
    coord.owner = this;
    this._subscribedTarget = target;
    this._subscribedCoord = { coord, opSeq };
    this._subscriptionReady = false;
    this._subscribed = true;
    this._subscribeStartedAt = performance.now();
    this._ttffMs = null;
    this._log('subscribing to gateway');
    this._unsubBinary = gateway.onBinary((buf: ArrayBuffer) => {
      if (!this._decoder || !this._subscriptionReady) return;
      try {
        const frame = decodeStreamFrame(buf);
        // Filter by resourceIndex if set (-1 = accept all for backward compat)
        if (this.resourceIndex >= 0 && frame.resourceIndex !== this.resourceIndex) return;
        this._painted.received(frame);
        this._decoder.decode(frame.payload, frame.timestampUs, frame.keyFrame, frame.catchUp);
      } catch {
        /* malformed frame */
      }
    });
    this._unsubTierChanged = gateway.subscribe<StreamTierChangedPayload>(
      Events.STREAM_TIER_CHANGED,
      (payload) => {
        if (payload.slotId !== target.slotId) return;
        if ((payload.resourceId ?? '') !== target.resourceId) return;
        this._effectiveTier = payload.effectiveTier;
        this._log('tier-changed', `${payload.requestedTier}->${payload.effectiveTier}`);
      },
    );
    const params = this._subscribeParams(target);

    void enqueueFeedOp(coord, async () => {
      if (
        generation !== this._subscribeGeneration ||
        this.paused ||
        this._disposed ||
        coord.owner !== this ||
        coord.seq !== opSeq
      ) {
        return;
      }
      try {
        const res = await gateway.request(
          Methods.STREAM_SUBSCRIBE,
          params,
          STREAM_SUBSCRIBE_TIMEOUT_MS,
        );
        if (generation !== this._subscribeGeneration || this.paused || this._disposed) {
          if (coord.owner === this && coord.seq === opSeq) {
            coord.owner = null;
            await gateway
              .request(Methods.STREAM_UNSUBSCRIBE, streamTargetParams(target))
              .catch(() => {});
          }
          return;
        }
        if (coord.owner !== this || coord.seq !== opSeq) return;
        const result = res as StreamSubscribeResult;
        this._applySubscribeResult(result);
        this._subscriptionReady = true;
        this._error = '';
        this._infoNotice = '';
      } catch (err) {
        if (generation !== this._subscribeGeneration) return;
        const rawMessage = err instanceof Error ? err.message : String(err);
        this._log('subscribe-error', rawMessage);
        if (/headless mode/i.test(rawMessage)) {
          this._infoNotice = rawMessage;
          this._error = '';
        } else {
          this._infoNotice = '';
          this._error = `Feed error: ${rawMessage}`;
        }
        // Tear down binary listener — no valid subscription, don't decode stale frames
        this._detachListeners();
        this._subscribed = false;
        this._subscribedTarget = null;
        this._subscribedCoord = null;
        if (coord.owner === this && coord.seq === opSeq) {
          coord.owner = null;
        }
        if (!this.paused && !this._disposed && /timeout|timed out/i.test((err as Error).message)) {
          this._retryTimer = setTimeout(() => {
            this._retryTimer = null;
            if (generation !== this._subscribeGeneration || this.paused || this._disposed) return;
            this._error = '';
            this._subscribeGateway();
          }, 1500);
        }
      }
    });
  }

  /** The gateway drops a viewer with its socket, so a new socket needs a new subscription. */
  private _connectionChanged(state: ConnectionState) {
    if (state !== 'connected') this._unsubscribeGateway();
    else if (this._supported && !this.mockSource && !this.paused && !this._subscribed) {
      this._error = '';
      this._setupDecoder();
      this._subscribeGateway();
    }
  }

  private _unsubscribeGateway() {
    this._subscribeGeneration++;
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
    if (!this._subscribed) return;
    const target = this._subscribedTarget ?? {
      slotId: this.slotId,
      platform: this.platform,
      resourceId: this.resourceId,
    };
    const coord = this._subscribedCoord?.coord ?? getFeedCoordinator(gateway, target);
    this._subscribedTarget = null;
    this._subscribedCoord = null;
    this._subscriptionReady = false;
    this._log('unsubscribing from gateway');
    if (this._painted.reset()) this._paintedChanged();
    this._detachListeners();
    this._subscribed = false;

    const unsubSeq = ++coord.seq;
    if (coord.owner === this) {
      coord.owner = null;
    }
    void enqueueFeedOp(coord, async () => {
      if (coord.owner !== null && coord.seq > unsubSeq) return;
      await gateway.request(Methods.STREAM_UNSUBSCRIBE, streamTargetParams(target)).catch(() => {});
    });
  }

  private _subscribeParams(target: StreamTarget): Record<string, unknown> {
    return {
      ...streamTargetParams(target),
      protocolVersion: 2,
      tier: this.tier,
    };
  }

  /** Server is the source of truth for resourceIndex, on first subscribe and on tier changes. */
  private _applySubscribeResult(result: StreamSubscribeResult) {
    this._protocolVersion = result.protocolVersion ?? 1;
    this._effectiveTier = result.effectiveTier ?? null;
    this.resourceIndex = typeof result.resourceIndex === 'number' ? result.resourceIndex : -1;
    this._log('assigned-resource-index', `idx=${this.resourceIndex}`);
  }

  private _detachListeners() {
    this._unsubBinary?.();
    this._unsubBinary = null;
    this._unsubTierChanged?.();
    this._unsubTierChanged = null;
  }

  /** Tier change on a live feed: the gateway upserts the same viewer, capture keeps running. */
  private _resubscribeTier() {
    const target = this._subscribedTarget;
    const owned = this._subscribedCoord;
    if (!target || !owned) return;
    const generation = this._subscribeGeneration;
    void enqueueFeedOp(owned.coord, async () => {
      if (generation !== this._subscribeGeneration || owned.coord.owner !== this) return;
      const res = await gateway.request(
        Methods.STREAM_SUBSCRIBE,
        { ...this._subscribeParams(target), retier: true },
        STREAM_SUBSCRIBE_TIMEOUT_MS,
      );
      if (generation === this._subscribeGeneration) {
        this._applySubscribeResult(res as StreamSubscribeResult);
      }
    }).catch((err: unknown) => this._log('tier-resubscribe-error', String(err)));
  }

  // Public method for feeding chunks from outside (dev harness wiring)
  feedChunk(data: Uint8Array, keyFrame: boolean, timestamp: number) {
    if (this.paused || !this._decoder) return;
    this._decoder.decode(data, timestamp, keyFrame);
  }

  private _renderToolbar() {
    const pauseBtnLabel = this.paused ? (this._frameCount > 0 ? 'Resume' : 'Stream') : 'Pause';
    return html`
      <div class="toolbar">
        <span class="toolbar-label">${this.slotId || 'Stream'}</span>
        ${this._width > 0
          ? html` <span class="toolbar-value">${this._width}x${this._height}</span> `
          : ''}
        <span class="toolbar-value">${this._fps} fps</span>
        ${this._effectiveTier
          ? html`<span class="toolbar-value">${this._effectiveTier}</span>`
          : ''}
        <span class="toolbar-value">#${this._frameCount}</span>
        <span class="toolbar-spacer"></span>
        <button class="toolbar-btn ${this.paused ? 'active' : ''}" @click=${this._togglePause}>
          ${pauseBtnLabel}
        </button>
        <button class="toolbar-btn" @click=${this._snapshot}>Snapshot</button>
      </div>
    `;
  }

  render() {
    if (!H264Decoder.isSupported()) {
      return html`
        <div class="toolbar">
          <span class="toolbar-label">Stream</span>
        </div>
        <div class="no-support">WebCodecs not supported. Use Chrome or Edge.</div>
      `;
    }

    return html`
      ${this.chromeless ? '' : this._renderToolbar()}
      <div class="canvas-wrap">
        ${this._infoNotice && !this.paused
          ? html`
              <div class="empty-state headless-state" data-testid="stream-headless-notice">
                <div class="empty-icon">&#9675;</div>
                <span class="headless-title">Headless browser</span>
                <span class="headless-detail">${this._infoNotice}</span>
              </div>
            `
          : this._frameCount === 0
            ? this.paused
              ? html`
                  <div class="empty-state">
                    <button
                      class="standby-play-btn"
                      title="Start streaming"
                      @click=${this._togglePause}
                    >
                      &#9654; Stream
                    </button>
                    <span>Stream paused</span>
                  </div>
                `
              : html`
                  <div class="empty-state">
                    <div class="empty-icon">&#9654;</div>
                    <span
                      >${this._subscriptionReady ? 'Waiting for frames...' : 'Subscribing...'}</span
                    >
                  </div>
                `
            : ''}
        <canvas
          width=${this._width || 360}
          height=${this._height || 780}
          style="display: ${this._frameCount === 0 || (this._infoNotice && !this.paused)
            ? 'none'
            : 'block'}"
        ></canvas>
      </div>
      ${this._error ? html`<div class="error-msg">${this._error}</div>` : ''}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'stream-feed': StreamFeed;
  }
}
