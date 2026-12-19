import type { ScreenStreamTier, StreamFrameV2 } from '@farmslot/protocol';

import type { GatewayHttpAuthHeaders } from '../../lib/gateway-http-auth';

import { type PaintedFrame, parsePlayerMessage, playerFrameScript } from './device-player-html';
import { DeviceStreamSocket, type StreamTarget } from './device-stream-socket';

/** Covers loading the page, starting the capture and the first painted frame. */
export const FIRST_FRAME_TIMEOUT_MS = 20_000;
const MAX_IN_FLIGHT = 30;
const DECODE_ERROR_LIMIT = 3;
const DECODE_ERROR_WINDOW_MS = 10_000;

export interface DeviceLiveState {
  phase: 'starting' | 'live' | 'snapshot';
  /** Why live video is not shown; set with `snapshot`. */
  reason?: string;
  painted?: PaintedFrame;
  fps: number;
  effectiveTier?: ScreenStreamTier;
}

/**
 * Bounds what is queued into the WebView. Injection has no backpressure of its own, so a stalled
 * page would otherwise collect video in memory. Past the limit, frames wait for the next keyframe.
 */
export class FrameGate {
  private sent = 0;
  private received = 0;
  private skipping = false;

  admit(keyFrame: boolean): 'send' | 'drop' | 'ask-keyframe' {
    const inFlight = this.sent - this.received;
    if (inFlight >= MAX_IN_FLIGHT) this.skipping = true;
    if (this.skipping) {
      if (inFlight > MAX_IN_FLIGHT / 2) return 'drop';
      if (!keyFrame) return 'ask-keyframe';
      this.skipping = false;
    }
    this.sent++;
    return 'send';
  }

  acknowledge(received: number): void {
    this.received = received;
  }
}

export interface DeviceLiveOptions {
  url: string;
  headers: GatewayHttpAuthHeaders;
  target: StreamTarget;
  tier: ScreenStreamTier;
  inject(script: string): void;
  onChange(state: DeviceLiveState): void;
  firstFrameTimeoutMs?: number;
}

/** One attempt at live video. It ends in `snapshot` with a reason and is never reused after that. */
export class DeviceLiveSession {
  private state: DeviceLiveState = { phase: 'starting', fps: 0 };
  private socket: DeviceStreamSocket | null = null;
  private readonly gate = new FrameGate();
  private readonly deadline: ReturnType<typeof setTimeout>;
  private errors: number[] = [];
  private keyframeAskedAt = 0;
  private subscribed = false;
  private ended = false;

  private readonly options: DeviceLiveOptions;

  constructor(options: DeviceLiveOptions) {
    this.options = { ...options };
    const timeout = options.firstFrameTimeoutMs ?? FIRST_FRAME_TIMEOUT_MS;
    this.deadline = setTimeout(
      () => this.fallBack(`No video frame arrived in ${timeout / 1000} s`),
      timeout,
    );
  }

  playerMessage(raw: string): void {
    if (this.ended) return;
    const message = parsePlayerMessage(raw);
    if (message.type === 'ready') this.playerReady(message.supported);
    else if (message.type === 'progress') {
      this.gate.acknowledge(message.received);
      if (message.fps !== this.state.fps) this.update({ fps: message.fps });
    } else if (message.type === 'painted') {
      clearTimeout(this.deadline);
      const { type: _type, ...painted } = message;
      this.update({ phase: 'live', painted });
    } else if (message.type === 'needKeyframe') this.askKeyframe();
    else this.decodeFailed(message.message);
  }

  setTier(tier: ScreenStreamTier): void {
    if (tier === this.options.tier) return;
    this.options.tier = tier;
    // Before the first subscribe resolves, `start` compares the tiers itself.
    if (this.subscribed) this.socket?.subscribe(tier, true).catch(this.failed);
  }

  /** The app refreshed its access token; the stream socket must present the new one. */
  setHeaders(headers: GatewayHttpAuthHeaders): void {
    if (headers.Authorization === this.options.headers.Authorization) return;
    this.options.headers = headers;
    this.socket?.authenticate(headers).catch(this.failed);
  }

  fallBack(reason: string): void {
    if (this.ended) return;
    this.close();
    this.state = { phase: 'snapshot', reason, fps: 0 };
    this.options.onChange(this.state);
  }

  close(): void {
    this.ended = true;
    clearTimeout(this.deadline);
    this.socket?.close();
    this.socket = null;
  }

  private readonly failed = (error: unknown): void => {
    this.fallBack(error instanceof Error ? error.message : String(error));
  };

  private update(change: Partial<DeviceLiveState>): void {
    this.state = { ...this.state, ...change };
    this.options.onChange(this.state);
  }

  private playerReady(supported: boolean): void {
    if (!supported) this.fallBack('This phone’s WebView cannot decode live video');
    // A reloaded page lost its decoder; the attempt cannot continue from here.
    else if (this.socket) this.fallBack('The video player restarted');
    else this.start().catch(this.failed);
  }

  private async start(): Promise<void> {
    const socket = new DeviceStreamSocket(this.options.url, this.options.target, {
      onFrame: (frame) => this.forward(frame),
      onTier: (effectiveTier) => this.update({ effectiveTier }),
      onClosed: () => this.fallBack('The video connection closed'),
    });
    this.socket = socket;
    await socket.authenticate(this.options.headers);
    const tier = this.options.tier;
    const result = await socket.subscribe(tier);
    if (this.ended) return;
    if (result.protocolVersion !== 2) {
      this.fallBack('This device’s node sends an older video format; update its node agent');
      return;
    }
    this.subscribed = true;
    if (this.options.tier !== tier) await socket.subscribe(this.options.tier, true);
  }

  private forward(frame: StreamFrameV2): void {
    const verdict = this.gate.admit(frame.keyFrame);
    if (verdict === 'send') this.options.inject(playerFrameScript(frame));
    else if (verdict === 'ask-keyframe') this.askKeyframe();
  }

  /** The gateway allows one request a second for each viewer. */
  private askKeyframe(): void {
    if (Date.now() - this.keyframeAskedAt < 1_000) return;
    this.keyframeAskedAt = Date.now();
    this.socket?.requestKeyframe().catch(this.failed);
  }

  private decodeFailed(message: string): void {
    const now = Date.now();
    this.errors = [...this.errors.filter((at) => now - at < DECODE_ERROR_WINDOW_MS), now];
    if (this.errors.length >= DECODE_ERROR_LIMIT)
      this.fallBack(`Video decoding failed: ${message}`);
  }
}
