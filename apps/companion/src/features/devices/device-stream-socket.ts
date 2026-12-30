import type { GatewaySocket } from '@farmslot/mobile-websocket';
import {
  decodeStreamFrameV2,
  type EventFrame,
  Events,
  Methods,
  type RequestFrame,
  type ResponseFrame,
  type ScreenStreamTier,
  STREAM_FRAME_V2_MAGIC,
  type StreamFrameV2,
  type StreamSubscribeResult,
  type StreamTierChangedPayload,
} from '@farmslot/protocol';

import type { GatewayHttpAuthHeaders } from '../../lib/gateway-http-auth';

const REQUEST_TIMEOUT_MS = 15_000;
/** The first subscribe may start the capture on the device's machine. */
const SUBSCRIBE_TIMEOUT_MS = 90_000;

export interface StreamTarget {
  slotId: string;
  resourceId: string;
}

export interface DeviceStreamHandlers {
  /** Never called for a socket whose binary frames go to the native player. */
  onFrame(frame: StreamFrameV2): void;
  /** The gateway named the stream, once; its first frame can already be here. */
  onResource?(resourceIndex: number): void;
  onTier(effective: ScreenStreamTier): void;
  /** Called once when the socket ends for any reason other than `close()`. */
  onClosed(): void;
}

interface Waiting {
  resolve(payload: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

function binarySocket(url: string): GatewaySocket {
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  return socket;
}

/** The `auth.connect` fields for the credential the app's own socket uses. */
export function streamAuthParams(headers: GatewayHttpAuthHeaders): {
  token?: string;
  password?: string;
} {
  const [scheme, value] = (headers.Authorization ?? '').split(' ');
  if (!value) return {};
  if (scheme === 'Bearer') return { token: value };
  const bytes = Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  return { password: new TextDecoder().decode(bytes).replace(/^:/, '') };
}

/**
 * One device's video on its own gateway socket. The app's main socket carries text frames only
 * and closes on anything else; a separate one also keeps video backpressure away from RPCs.
 * The credential goes out in the `auth.connect` frame and nowhere else.
 */
export class DeviceStreamSocket {
  private readonly socket: GatewaySocket;
  private readonly opened: Promise<void>;
  private readonly waiting = new Map<string, Waiting>();
  private requestId = 0;
  private resourceIndex: number | null = null;
  private ended = false;

  constructor(
    url: string,
    private readonly target: StreamTarget,
    private readonly handlers: DeviceStreamHandlers,
    socket: GatewaySocket = binarySocket(url),
  ) {
    this.socket = socket;
    // Settles on a failed connection too: `request` then refuses with the reason.
    this.opened = new Promise((resolve) => {
      socket.onopen = () => resolve();
      socket.onclose = () => {
        this.end();
        resolve();
      };
    });
    socket.onmessage = (event) => this.receive(event.data);
  }

  /** Also called on a live socket when the app's access token was refreshed. */
  async authenticate(headers: GatewayHttpAuthHeaders): Promise<void> {
    await this.opened;
    await this.request(Methods.AUTH_CONNECT, {
      clientKind: 'companion',
      ...streamAuthParams(headers),
    });
  }

  /** `retier` changes the quality of a live stream without restarting the decoder. */
  async subscribe(tier: ScreenStreamTier, retier = false): Promise<StreamSubscribeResult> {
    const result = await this.request<StreamSubscribeResult>(
      Methods.STREAM_SUBSCRIBE,
      { ...this.target, protocolVersion: 2, tier, ...(retier ? { retier } : {}) },
      SUBSCRIBE_TIMEOUT_MS,
      // Set while the response is handled: the first keyframe can be the very next message.
      ({ resourceIndex }) => {
        this.resourceIndex = resourceIndex ?? null;
        if (resourceIndex !== undefined && !retier) this.handlers.onResource?.(resourceIndex);
      },
    );
    if (result.effectiveTier) this.handlers.onTier(result.effectiveTier);
    return result;
  }

  async requestKeyframe(): Promise<void> {
    await this.request(Methods.STREAM_REQUEST_IDR, this.target);
  }

  /** Closing the socket ends its subscription on the gateway. */
  close(): void {
    this.ended = true;
    this.socket.close();
    this.rejectWaiting();
  }

  private end(): void {
    if (this.ended) return;
    this.ended = true;
    this.rejectWaiting();
    this.handlers.onClosed();
  }

  private rejectWaiting(): void {
    for (const { reject, timer } of this.waiting.values()) {
      clearTimeout(timer);
      reject(new Error('The video connection closed'));
    }
    this.waiting.clear();
  }

  private request<T>(
    method: string,
    params: unknown,
    timeout = REQUEST_TIMEOUT_MS,
    received?: (payload: T) => void,
  ): Promise<T> {
    if (this.ended) return Promise.reject(new Error('The video connection closed'));
    const id = String(++this.requestId);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`${method} timed out after ${timeout / 1000} s`));
      }, timeout);
      this.waiting.set(id, {
        resolve: (payload) => {
          received?.(payload as T);
          resolve(payload as T);
        },
        reject,
        timer,
      });
      const frame: RequestFrame = { type: 'req', id, method, params };
      this.socket.send(JSON.stringify(frame));
    });
  }

  private receive(data: unknown): void {
    if (this.ended) return;
    if (data instanceof ArrayBuffer) {
      const bytes = new Uint8Array(data);
      // An older node's v1 frames can arrive before the subscribe result ends this session.
      if (bytes[0] !== STREAM_FRAME_V2_MAGIC) return;
      const frame = decodeStreamFrameV2(bytes);
      if (frame.resourceIndex === this.resourceIndex) this.handlers.onFrame(frame);
      return;
    }
    if (typeof data !== 'string' || isOtherEvent(data)) return;
    const message = JSON.parse(data) as ResponseFrame | EventFrame;
    if (message.type === 'event') this.receiveEvent(message);
    else this.receiveResponse(message);
  }

  private receiveEvent(message: EventFrame): void {
    if (message.event !== Events.STREAM_TIER_CHANGED) return;
    const change = message.payload as StreamTierChangedPayload;
    if (change.slotId === this.target.slotId && change.resourceId === this.target.resourceId)
      this.handlers.onTier(change.effectiveTier);
  }

  private receiveResponse(message: ResponseFrame): void {
    const waiting = this.waiting.get(message.id);
    if (!waiting) return;
    this.waiting.delete(message.id);
    clearTimeout(waiting.timer);
    if (message.ok) waiting.resolve(message.payload);
    else waiting.reject(new Error(message.error?.message ?? 'The gateway refused the request'));
  }
}

/**
 * The gateway broadcasts farm events to every admin socket, some of them hundreds of kilobytes.
 * The main socket already handles them; this one skips the parse when the envelope names another
 * event, and parses anything it does not recognise.
 */
function isOtherEvent(text: string): boolean {
  const name = /^\{"type":"event","event":"([^"]*)"/.exec(text.slice(0, 120))?.[1];
  return name !== undefined && name !== Events.STREAM_TIER_CHANGED;
}
