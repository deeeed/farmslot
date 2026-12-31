import type { EventSubscription } from 'expo-modules-core';

interface NativeEvents {
  onOpen: { id: number; extensions: string };
  onMessage: { id: number; data: string };
  onClose: { id: number; code: number; reason: string; error: string; blocked: boolean };
}

interface FarmslotWebSocketNativeModule {
  /** Missing in a build whose sockets drop binary frames. */
  readonly binarySinks?: boolean;
  /** Missing in a build without the device key functions below. */
  readonly deviceKey?: boolean;
  /** Creates the key on first use. */
  deviceKeyPublic(): Promise<{ x: string; y: string }>;
  /** ES256 over the UTF-8 text, as base64url of the 64-byte `r || s`. */
  deviceKeySign(text: string): Promise<string>;
  /** Base64url, like every value here. */
  sha256(text: string): string;
  randomId(): string;
  connect(id: number, url: string): void;
  /** False when the socket can no longer send it. */
  send(id: number, text: string): boolean;
  close(id: number, code: number, reason: string): void;
  addListener<Name extends keyof NativeEvents>(
    name: Name,
    listener: (event: NativeEvents[Name]) => void,
  ): EventSubscription;
}

/** Declared as a method, so a standard `WebSocket`, whose events carry more, fits `GatewaySocket`. */
type Handler<Event> = { handle(event: Event): void }['handle'] | null;

/** The part of a WebSocket, and of its events, the gateway client uses. */
export interface GatewaySocket {
  readonly readyState: number;
  onopen: Handler<unknown>;
  onmessage: Handler<{ data: string }>;
  onerror: Handler<unknown>;
  onclose: Handler<{ code: number; reason: string }>;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  /** The negotiated `Sec-WebSocket-Extensions`; React Native's own socket does not report it. */
  readonly extensions?: string;
}

/** A gateway socket whose binary frames go to a native sink. Text still arrives here. */
export interface VideoSocket extends GatewaySocket {
  /** Names this socket to the native player. */
  readonly sourceId: number;
  /** App Transport Security refused the URL; only React Native's socket can reach it. */
  onblocked: (() => void) | null;
}

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

const sockets = new Map<number, CompressedWebSocket>();
let nextId = 0;
let native: FarmslotWebSocketNativeModule | null | undefined;

function nativeModule(): FarmslotWebSocketNativeModule | null {
  if (native !== undefined) return native;
  native = null;
  // Loaded only where native modules exist: expo-modules-core cannot be imported in Node or tests.
  if (globalThis.navigator?.product !== 'ReactNative') return native;
  const { requireOptionalNativeModule } =
    require('expo-modules-core') as typeof import('expo-modules-core');
  native = requireOptionalNativeModule<FarmslotWebSocketNativeModule>('FarmslotWebSocket');
  native?.addListener('onOpen', (event) => sockets.get(event.id)?.opened(event.extensions));
  native?.addListener('onMessage', (event) => sockets.get(event.id)?.received(event.data));
  native?.addListener('onClose', (event) => sockets.get(event.id)?.closed(event));
  return native;
}

class CompressedWebSocket implements GatewaySocket {
  onopen: GatewaySocket['onopen'] = null;
  onclose: GatewaySocket['onclose'] = null;
  onerror: GatewaySocket['onerror'] = null;
  onmessage: GatewaySocket['onmessage'] = null;
  extensions = '';
  protected readonly id = ++nextId;
  protected state: number = CONNECTING;
  private fallback?: GatewaySocket;

  constructor(
    private readonly module: FarmslotWebSocketNativeModule,
    private readonly url: string,
  ) {
    sockets.set(this.id, this);
    try {
      module.connect(this.id, url);
    } catch (error) {
      sockets.delete(this.id);
      throw error;
    }
  }

  get readyState(): number {
    return this.fallback?.readyState ?? this.state;
  }

  send(data: string): void {
    if (this.fallback) return this.fallback.send(data);
    if (this.state === CONNECTING) throw new Error('WebSocket is still connecting');
    // A refused frame must fail its request: the caller clears a draft once this returns.
    if (this.state === OPEN && !this.module.send(this.id, data))
      throw new Error('WebSocket closed before the message was sent');
  }

  close(code = 1000, reason = ''): void {
    if (this.fallback) return this.fallback.close(code, reason);
    if (this.state === CLOSING || this.state === CLOSED) return;
    this.state = CLOSING;
    this.module.close(this.id, code, reason);
  }

  opened(extensions: string): void {
    if (this.state !== CONNECTING) return;
    this.state = OPEN;
    this.extensions = extensions;
    this.onopen?.({ type: 'open' });
  }

  received(data: string): void {
    if (this.state !== OPEN) return;
    this.onmessage?.({ data });
  }

  closed({ code, reason, error, blocked }: NativeEvents['onClose']): void {
    sockets.delete(this.id);
    // App Transport Security covers URLSession but not React Native's own socket, which already
    // reaches such a gateway (cleartext ws:// to a named host).
    if (blocked && this.state === CONNECTING) return this.refused();
    this.state = CLOSED;
    if (error) this.onerror?.({ message: error });
    this.onclose?.({ code, reason });
  }

  protected refused(): void {
    const socket: GatewaySocket = new WebSocket(this.url);
    this.fallback = socket;
    socket.onopen = (event) => this.onopen?.(event);
    socket.onmessage = (event) => this.onmessage?.(event);
    socket.onerror = (event) => this.onerror?.(event);
    socket.onclose = (event) => this.onclose?.(event);
  }
}

/** Never switches sockets: the native player would wait on one that carries nothing. */
class NativeVideoSocket extends CompressedWebSocket implements VideoSocket {
  onblocked: VideoSocket['onblocked'] = null;

  get sourceId(): number {
    return this.id;
  }

  protected override refused(): void {
    this.state = CLOSED;
    this.onblocked?.();
  }
}

/** This phone's non-extractable P-256 key, in the form `dpopSigner` takes. */
export interface NativeDeviceKey {
  readonly x: string;
  readonly y: string;
  randomId(): string;
  sha256(text: string): Promise<string>;
  sign(text: string): Promise<string>;
}

/** Null when this build has no native signer. */
export async function nativeDeviceKey(): Promise<NativeDeviceKey | null> {
  const module = nativeModule();
  if (!module?.deviceKey) return null;
  const { x, y } = await module.deviceKeyPublic();
  return {
    x,
    y,
    randomId: () => module.randomId(),
    sha256: async (text) => module.sha256(text),
    sign: (text) => module.deviceKeySign(text),
  };
}

/** True in a build that carries the native module. */
export function isCompressedWebSocketAvailable(): boolean {
  return nativeModule() !== null;
}

/**
 * Opens a gateway socket that negotiates permessage-deflate on iOS and compresses every frame on
 * Android. Without the native module (an older build, web, Node) it is the standard `WebSocket`.
 */
export function openGatewaySocket(url: string): GatewaySocket {
  const module = nativeModule();
  return module ? new CompressedWebSocket(module, url) : new WebSocket(url);
}

/** Null when this build has no native binary support. */
export function openVideoSocket(url: string): VideoSocket | null {
  const module = nativeModule();
  return module?.binarySinks ? new NativeVideoSocket(module, url) : null;
}
