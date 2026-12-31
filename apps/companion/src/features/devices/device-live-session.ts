import { type DeviceVideoPlayer, NativePlayerFailure } from '@farmslot/mobile-device-video';
import type { VideoSocket } from '@farmslot/mobile-websocket';
import type { ScreenStreamTier, StreamFrameV2 } from '@farmslot/protocol';

import type { SocketAuthenticator } from '../../lib/gateway-device-keys';
import type { GatewayHttpAuthHeaders } from '../../lib/gateway-http-auth';

import type { NativeVideo, PlayerKind } from './device-player';
import { type PaintedFrame, parsePlayerMessage, playerFrameScript } from './device-player-html';
import { DeviceStreamSocket, type StreamTarget } from './device-stream-socket';
import { ThermalCap } from './thermal-cap';

/** Covers loading the page, starting the capture and the first painted frame. */
export const FIRST_FRAME_TIMEOUT_MS = 20_000;
const MAX_IN_FLIGHT = 30;
const DECODE_ERROR_LIMIT = 3;
const DECODE_ERROR_WINDOW_MS = 10_000;

export interface DeviceLiveState {
  phase: 'starting' | 'live' | 'snapshot';
  player: PlayerKind;
  /** Why the WebView stands in for the native player. */
  nativeRefused?: string;
  /** What the native view shows; set while `player` is `native`. */
  nativePlayer?: DeviceVideoPlayer;
  /** Why live video is not shown; set with `snapshot`. */
  reason?: string;
  painted?: PaintedFrame;
  /** The picture is changing: no touch or key may name `painted` any more. */
  inputSuspended?: boolean;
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
  /** The app's current sign-in; a change makes the stream socket sign in again. */
  headers: GatewayHttpAuthHeaders;
  authenticate: SocketAuthenticator;
  target: StreamTarget;
  tier: ScreenStreamTier;
  /** Tried first; undefined while the feature is off. */
  native?: NativeVideo;
  inject(script: string): void;
  onChange(state: DeviceLiveState): void;
  firstFrameTimeoutMs?: number;
}

/**
 * One attempt at live video: the native player if there is one, then the WebView, then `snapshot`
 * with a reason. It only moves down, and is never reused after the last step.
 */
export class DeviceLiveSession {
  private state: DeviceLiveState = { phase: 'starting', player: 'webview', fps: 0 };
  private socket: DeviceStreamSocket | null = null;
  private player: DeviceVideoPlayer | null = null;
  private thermal: ThermalCap | null = null;
  private readonly gate = new FrameGate();
  private deadline: ReturnType<typeof setTimeout> | undefined;
  private errors: number[] = [];
  private keyframeAskedAt = 0;
  private sentTier: ScreenStreamTier | undefined;
  private subscribed = false;
  private ended = false;

  private readonly options: DeviceLiveOptions;

  constructor(options: DeviceLiveOptions) {
    this.options = { ...options };
    this.awaitFirstFrame();
    const { native } = options;
    if (!native) return;
    if ('unavailable' in native) this.useWebView(native.unavailable);
    else this.startNative(native);
  }

  /** A message from the WebView's page. */
  playerMessage(raw: string): void {
    if (this.ended || this.state.player !== 'webview') return;
    const message = parsePlayerMessage(raw);
    if (message.type === 'ready') this.playerReady(message.supported);
    else if (message.type === 'progress') {
      this.gate.acknowledge(message.received);
      this.showFps(message.fps);
    } else if (message.type === 'painted') {
      const { type: _type, ...painted } = message;
      this.showPainted(painted);
    } else if (message.type === 'needKeyframe') this.askKeyframe();
    else this.decodeFailed(message.message);
  }

  setTier(tier: ScreenStreamTier): void {
    this.options.tier = tier;
    this.retier();
  }

  /** Whether a finger is on the stage; a hot phone's tier change waits for it to lift. */
  setTouching(touching: boolean): void {
    this.thermal?.setTouching(touching);
  }

  /** The app refreshed its access token; the stream socket must present the new one. */
  setHeaders(headers: GatewayHttpAuthHeaders): void {
    if (headers.Authorization === this.options.headers.Authorization) return;
    this.options.headers = headers;
    this.send((socket) => socket.authenticate(this.options.authenticate));
  }

  fallBack(reason: string): void {
    if (this.ended) return;
    this.close();
    const { player, nativeRefused } = this.state;
    this.state = { phase: 'snapshot', player, nativeRefused, reason, fps: 0 };
    this.options.onChange(this.state);
  }

  close(): void {
    this.ended = true;
    this.closePlayer();
  }

  private closePlayer(): void {
    clearTimeout(this.deadline);
    this.thermal?.stop();
    this.thermal = null;
    this.socket?.close();
    this.socket = null;
    this.player?.release();
    this.player = null;
    this.subscribed = false;
  }

  private awaitFirstFrame(): void {
    const timeout = this.options.firstFrameTimeoutMs ?? FIRST_FRAME_TIMEOUT_MS;
    this.deadline = setTimeout(
      () => this.fallBack(`No video frame arrived in ${timeout / 1000} s`),
      timeout,
    );
  }

  private update(change: Partial<DeviceLiveState>): void {
    this.state = { ...this.state, ...change };
    this.options.onChange(this.state);
  }

  private showFps(fps: number): void {
    if (fps !== this.state.fps) this.update({ fps });
  }

  private showPainted(painted: PaintedFrame): void {
    clearTimeout(this.deadline);
    this.update({ phase: 'live', painted, inputSuspended: false });
  }

  /** The native player cannot go on, but the video may still work in the page. */
  private useWebView(nativeRefused: string): void {
    if (this.ended) return;
    this.closePlayer();
    this.errors = [];
    this.state = { phase: 'starting', player: 'webview', nativeRefused, fps: 0 };
    this.awaitFirstFrame();
    this.options.onChange(this.state);
  }

  private startNative(native: Exclude<NativeVideo, { unavailable: string }>): void {
    let socket: VideoSocket | null;
    try {
      socket = native.openSocket(this.options.url);
    } catch (error) {
      return this.fallBack(errorMessage(error));
    }
    if (!socket) return this.useWebView('this build has no native video socket');
    socket.onblocked = () =>
      this.useWebView('iOS lets only the web player reach this gateway address');
    let player: DeviceVideoPlayer;
    try {
      player = native.createPlayer(socket.sourceId);
    } catch (error) {
      socket.close();
      return this.useWebView(errorMessage(error));
    }
    this.player = player;
    this.thermal = new ThermalCap({
      onChange: () => this.retier(),
      onTooHot: (reason) => this.fallBack(reason),
    });
    this.listen(player, this.thermal);
    this.update({ player: 'native', nativePlayer: player });
    this.start(socket, (resourceIndex) => player.arm(resourceIndex));
  }

  private listen(player: DeviceVideoPlayer, thermal: ThermalCap): void {
    // Events already on their way when the player was released are not this attempt's any more.
    const current =
      <Args extends unknown[]>(handle: (...args: Args) => void) =>
      (...args: Args) => {
        if (this.player === player) handle(...args);
      };
    player.addListener(
      'painted',
      current((painted) => this.showPainted(painted)),
    );
    player.addListener(
      'inputSuspended',
      current(() => this.update({ inputSuspended: true })),
    );
    player.addListener(
      'progress',
      current(({ fps }) => this.showFps(fps)),
    );
    // The player spaces its own requests.
    player.addListener(
      'needKeyframe',
      current(() => this.send((socket) => socket.requestKeyframe())),
    );
    player.addListener(
      'decodeError',
      current(({ message, code }) => this.nativeFailed(message, code)),
    );
    player.addListener(
      'thermal',
      current((state) => thermal.thermal(state)),
    );
  }

  private nativeFailed(message: string, code: number): void {
    // The page would read the same broken stream.
    if (code === NativePlayerFailure.truncatedMessage) this.fallBack(message);
    else if (
      code === NativePlayerFailure.nothingPainted ||
      code === NativePlayerFailure.unconfirmedPicture
    )
      this.useWebView(message);
    else this.decodeFailed(message);
  }

  private playerReady(supported: boolean): void {
    if (!supported) this.fallBack('This phone’s WebView cannot decode live video');
    // A reloaded page lost its decoder; the attempt cannot continue from here.
    else if (this.socket) this.fallBack('The video player restarted');
    else this.start();
  }

  private start(video?: VideoSocket, onResource?: (resourceIndex: number) => void): void {
    const { url, target } = this.options;
    try {
      this.socket = new DeviceStreamSocket(
        url,
        target,
        {
          onFrame: (frame) => this.forward(frame),
          onResource,
          onTier: (effectiveTier) => {
            this.thermal?.setEffective(effectiveTier);
            this.update({ effectiveTier });
          },
          onClosed: () => this.fallBack('The video connection closed'),
        },
        video,
      );
    } catch (error) {
      return this.fallBack(errorMessage(error));
    }
    this.send((socket) => this.subscribe(socket));
  }

  private async subscribe(socket: DeviceStreamSocket): Promise<void> {
    await socket.authenticate(this.options.authenticate);
    this.sentTier = this.wantedTier();
    const result = await socket.subscribe(this.sentTier);
    if (this.socket !== socket) return;
    if (result.protocolVersion !== 2) {
      this.fallBack('This device’s node sends an older video format; update its node agent');
      return;
    }
    this.subscribed = true;
    this.retier();
  }

  /** Runs a request; its failure ends the attempt unless a later player has taken over. */
  private send(work: (socket: DeviceStreamSocket) => Promise<unknown>): void {
    const { socket } = this;
    if (!socket) return;
    work(socket).catch((error: unknown) => {
      if (this.socket === socket) this.fallBack(errorMessage(error));
    });
  }

  private wantedTier(): ScreenStreamTier {
    return this.thermal?.limit(this.options.tier) ?? this.options.tier;
  }

  /** Before the first subscribe resolves, `subscribe` compares the tiers itself. */
  private retier(): void {
    const tier = this.wantedTier();
    if (!this.subscribed || tier === this.sentTier) return;
    this.sentTier = tier;
    this.send((socket) => socket.subscribe(tier, true));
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
    this.send((socket) => socket.requestKeyframe());
  }

  private decodeFailed(message: string): void {
    const now = Date.now();
    this.errors = [...this.errors.filter((at) => now - at < DECODE_ERROR_WINDOW_MS), now];
    if (this.errors.length < DECODE_ERROR_LIMIT) return;
    if (this.player) this.useWebView(message);
    else this.fallBack(`Video decoding failed: ${message}`);
  }
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
