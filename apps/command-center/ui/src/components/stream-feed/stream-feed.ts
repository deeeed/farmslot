// <stream-feed> — renders H.264 screen stream to canvas via WebCodecs

import { css, html, LitElement, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { Methods } from '@farmslot/protocol';

import type { MockH264Source } from '../../dev/mock-h264-source.js';
import { gateway } from '../../gateway-client.js';
import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

import { decodeStreamFrame } from './binary-codec.js';
import { H264Decoder } from './h264-decoder.js';

let instanceSeq = 0;
const STREAM_SUBSCRIBE_TIMEOUT_MS = 90_000;

interface StreamTarget {
  slotId: string;
  platform: string;
  resourceId: string;
}

interface FeedCoordinatorEntry {
  owner: StreamFeed | null;
  seq: number;
  inFlight: number;
  tail: Promise<void>;
}

const feedCoordinators = new WeakMap<object, Map<string, FeedCoordinatorEntry>>();

function feedCoordinationKey(target: StreamTarget): string {
  return `${target.slotId}:${target.resourceId || target.platform || 'auto'}`;
}

function getFeedCoordinator(key: string): FeedCoordinatorEntry {
  let byKey = feedCoordinators.get(gateway);
  if (!byKey) {
    byKey = new Map();
    feedCoordinators.set(gateway, byKey);
  }
  let entry = byKey.get(key);
  if (!entry) {
    entry = { owner: null, seq: 0, inFlight: 0, tail: Promise.resolve() };
    byKey.set(key, entry);
  }
  return entry;
}

function enqueueFeedOp(entry: FeedCoordinatorEntry, op: () => Promise<void>): Promise<void> {
  const run = (): Promise<void> => {
    entry.inFlight++;
    let result: Promise<void>;
    try {
      result = op();
    } catch (err) {
      entry.inFlight--;
      return Promise.reject(err);
    }
    return result.finally(() => {
      entry.inFlight--;
    });
  };
  const next = entry.inFlight === 0 ? run() : entry.tail.then(run, run);
  entry.tail = next.catch(() => {});
  return next;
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

  @state() private _width = 0;
  @state() private _height = 0;
  @state() private _fps = 0;
  @state() private _frameCount = 0;
  @state() private _error = '';
  @state() private _infoNotice = '';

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

  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px solid #1e1e36;
      border-radius: ${unsafeCSS(radii.md)};
      overflow: hidden;
      min-height: 120px;
    }

    .toolbar {
      display: flex;
      align-items: center;
      gap: ${unsafeCSS(spacing.md)};
      padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
      background: ${unsafeCSS(colors.bgCard)};
      border-bottom: 1px solid #1e1e36;
      flex-shrink: 0;
    }

    .toolbar-label {
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      color: ${unsafeCSS(colors.textMuted)};
    }

    .toolbar-value {
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      color: ${unsafeCSS(colors.textSecondary)};
    }

    .toolbar-spacer {
      flex: 1;
    }

    .toolbar-btn {
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: 10px;
      padding: 2px 8px;
      border: 1px solid #2a2a44;
      border-radius: 3px;
      background: transparent;
      color: ${unsafeCSS(colors.textSecondary)};
      cursor: pointer;
      transition: all 0.1s;
    }

    .toolbar-btn:hover {
      background: rgba(99, 102, 241, 0.12);
      color: ${unsafeCSS(colors.textPrimary)};
    }

    .toolbar-btn.active {
      background: ${unsafeCSS(colors.accent)}22;
      color: ${unsafeCSS(colors.accent)};
      border-color: ${unsafeCSS(colors.accent)}44;
    }

    .canvas-wrap {
      flex: 1;
      position: relative;
      min-height: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #000;
    }

    canvas {
      display: block;
      max-width: 100%;
      max-height: 100%;
      object-fit: contain;
    }

    .no-support {
      display: flex;
      align-items: center;
      justify-content: center;
      flex: 1;
      padding: ${unsafeCSS(spacing.xl)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
      color: ${unsafeCSS(colors.statusWarn)};
      text-align: center;
    }

    .error-msg {
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      color: ${unsafeCSS(colors.statusFail)};
      padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
      background: ${unsafeCSS(colors.statusFail)}0a;
      border-top: 1px solid ${unsafeCSS(colors.statusFail)}22;
    }

    .empty-state {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: ${unsafeCSS(spacing.md)};
      flex: 1;
      color: ${unsafeCSS(colors.textMuted)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
    }

    .empty-icon {
      font-size: 32px;
      opacity: 0.3;
    }

    .headless-state {
      padding: ${unsafeCSS(spacing.xl)};
      text-align: center;
      max-width: 320px;
    }

    .headless-title {
      color: ${unsafeCSS(colors.textSecondary)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
    }

    .headless-detail {
      color: ${unsafeCSS(colors.textMuted)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      line-height: 1.5;
    }

    .standby-play-btn {
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.lg)};
      border: 1px solid ${unsafeCSS(colors.accent)}66;
      border-radius: ${unsafeCSS(radii.sm)};
      background: ${unsafeCSS(colors.accent)}1a;
      color: ${unsafeCSS(colors.textPrimary)};
      cursor: pointer;
      transition:
        background 0.15s,
        border-color 0.15s;
    }

    .standby-play-btn:hover {
      background: ${unsafeCSS(colors.accent)}33;
      border-color: ${unsafeCSS(colors.accent)};
    }
  `;

  connectedCallback() {
    super.connectedCallback();
    this._disposed = false;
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
      this._ctx = this._canvas.getContext('2d');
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
    this._decoder = new H264Decoder(
      (frame: VideoFrame) => this._onVideoFrame(frame),
      (err: Error) => {
        this._log('decoder-error', err.message);
        this._error = err.message;
        if (!this.paused) {
          this._log('decoder-recover');
          this._setupDecoder();
        }
      },
    );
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

    // Track FPS
    this._fpsTimestamps.push(performance.now());
    this._frameCount++;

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
    frame.close();
    this._pendingFrame = null;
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
    const coord = getFeedCoordinator(feedCoordinationKey(target));
    const opSeq = ++coord.seq;
    coord.owner = this;
    this._subscribedTarget = target;
    this._subscribedCoord = { coord, opSeq };
    this._subscriptionReady = false;
    this._subscribed = true;
    this._log('subscribing to gateway');
    this._unsubBinary = gateway.onBinary((buf: ArrayBuffer) => {
      if (!this._decoder || !this._subscriptionReady) return;
      try {
        const frame = decodeStreamFrame(buf);
        // Filter by resourceIndex if set (-1 = accept all for backward compat)
        if (this.resourceIndex >= 0 && frame.resourceIndex !== this.resourceIndex) return;
        this._decoder.decode(frame.payload, frame.timestampMs, frame.keyFrame);
      } catch {
        /* malformed frame */
      }
    });
    const params: Record<string, unknown> = { slotId: target.slotId };
    if (target.platform) params.platform = target.platform;
    if (target.resourceId) params.resourceId = target.resourceId;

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
              .request(Methods.STREAM_UNSUBSCRIBE, {
                slotId: target.slotId,
                ...(target.platform ? { platform: target.platform } : {}),
                ...(target.resourceId ? { resourceId: target.resourceId } : {}),
              })
              .catch(() => {});
          }
          return;
        }
        if (coord.owner !== this || coord.seq !== opSeq) return;
        // Always use server-assigned resourceIndex (server is source of truth)
        const result = res as { ok: boolean; resourceIndex?: number };
        if (typeof result.resourceIndex === 'number') {
          this.resourceIndex = result.resourceIndex;
          this._log('assigned-resource-index', `idx=${result.resourceIndex}`);
        } else {
          this.resourceIndex = -1;
        }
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
        this._unsubBinary?.();
        this._unsubBinary = null;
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
    const coord = this._subscribedCoord?.coord ?? getFeedCoordinator(feedCoordinationKey(target));
    this._subscribedTarget = null;
    this._subscribedCoord = null;
    this._subscriptionReady = false;
    this._log('unsubscribing from gateway');
    this._unsubBinary?.();
    this._unsubBinary = null;
    this._subscribed = false;

    const unsubSeq = ++coord.seq;
    if (coord.owner === this) {
      coord.owner = null;
    }
    void enqueueFeedOp(coord, async () => {
      if (coord.owner !== null && coord.seq > unsubSeq) return;
      await gateway
        .request(Methods.STREAM_UNSUBSCRIBE, {
          slotId: target.slotId,
          ...(target.platform ? { platform: target.platform } : {}),
          ...(target.resourceId ? { resourceId: target.resourceId } : {}),
        })
        .catch(() => {});
    });
  }

  // Public method for feeding chunks from outside (dev harness wiring)
  feedChunk(data: Uint8Array, keyFrame: boolean, timestamp: number) {
    if (this.paused || !this._decoder) return;
    this._decoder.decode(data, timestamp, keyFrame);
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

    const pauseBtnLabel = this.paused ? (this._frameCount > 0 ? 'Resume' : 'Stream') : 'Pause';

    return html`
      <div class="toolbar">
        <span class="toolbar-label">${this.slotId || 'Stream'}</span>
        ${this._width > 0
          ? html` <span class="toolbar-value">${this._width}x${this._height}</span> `
          : ''}
        <span class="toolbar-value">${this._fps} fps</span>
        <span class="toolbar-value">#${this._frameCount}</span>
        <span class="toolbar-spacer"></span>
        <button class="toolbar-btn ${this.paused ? 'active' : ''}" @click=${this._togglePause}>
          ${pauseBtnLabel}
        </button>
        <button class="toolbar-btn" @click=${this._snapshot}>Snapshot</button>
      </div>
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
