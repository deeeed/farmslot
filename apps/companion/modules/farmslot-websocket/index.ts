import type { EventSubscription } from 'expo-modules-core';

interface NativeEvents {
  onOpen: { id: number; extensions: string };
  onMessage: { id: number; data: string };
  onClose: { id: number; code: number; reason: string; error: string; blocked: boolean };
}

interface FarmslotWebSocketNativeModule {
  connect(id: number, url: string): void;
  send(id: number, text: string): void;
  close(id: number, code: number, reason: string): void;
  addListener<Name extends keyof NativeEvents>(
    name: Name,
    listener: (event: NativeEvents[Name]) => void,
  ): EventSubscription;
}

/** The part of the standard WebSocket the gateway client uses. */
export type GatewaySocket = Pick<
  WebSocket,
  'readyState' | 'onopen' | 'onclose' | 'onerror' | 'onmessage' | 'send' | 'close'
> & {
  /** The negotiated `Sec-WebSocket-Extensions`; React Native's own socket does not report it. */
  readonly extensions?: string;
};

type ReadyState = WebSocket['readyState'];
const CONNECTING: ReadyState = 0;
const OPEN: ReadyState = 1;
const CLOSING: ReadyState = 2;
const CLOSED: ReadyState = 3;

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
  onopen: WebSocket['onopen'] = null;
  onclose: WebSocket['onclose'] = null;
  onerror: WebSocket['onerror'] = null;
  onmessage: WebSocket['onmessage'] = null;
  extensions = '';
  private readonly id = ++nextId;
  private state: ReadyState = CONNECTING;
  private fallback?: WebSocket;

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

  get readyState(): ReadyState {
    return this.fallback?.readyState ?? this.state;
  }

  send(data: string): void {
    if (this.fallback) return this.fallback.send(data);
    if (this.state === CONNECTING) throw new Error('WebSocket is still connecting');
    if (this.state === OPEN) this.module.send(this.id, data);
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
    this.onopen?.call(this as unknown as WebSocket, { type: 'open' } as Event);
  }

  received(data: string): void {
    if (this.state !== OPEN) return;
    this.onmessage?.call(this as unknown as WebSocket, { type: 'message', data } as MessageEvent);
  }

  closed({ code, reason, error, blocked }: NativeEvents['onClose']): void {
    sockets.delete(this.id);
    // App Transport Security covers URLSession but not React Native's own socket, which already
    // reaches such a gateway (cleartext ws:// to a named host).
    if (blocked && this.state === CONNECTING) return this.useStandardSocket();
    this.state = CLOSED;
    const target = this as unknown as WebSocket;
    if (error) this.onerror?.call(target, { type: 'error', message: error } as unknown as Event);
    this.onclose?.call(target, { type: 'close', code, reason, wasClean: !error } as CloseEvent);
  }

  private useStandardSocket(): void {
    const socket = new WebSocket(this.url);
    const target = this as unknown as WebSocket;
    this.fallback = socket;
    socket.onopen = (event) => this.onopen?.call(target, event);
    socket.onmessage = (event) => this.onmessage?.call(target, event);
    socket.onerror = (event) => this.onerror?.call(target, event);
    socket.onclose = (event) => this.onclose?.call(target, event);
  }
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
