import type { IncomingMessage, Server as HttpServer } from 'node:http';
import { networkInterfaces } from 'node:os';

import type { ServerOptions } from 'ws';

import { normalizePeerIp } from '../core/listen-address.js';

import type { ClientState } from './client-state.js';

/**
 * Inbound WebSocket frame limit (matches `ws` library default of 100 MiB).
 * Oversized frames are rejected with close code 1009. Without a socket-level
 * `error` listener, `ws` emits an unhandled `error` event and Node exits —
 * that is what took the farmdev gateway down on large reconnect/re-present
 * traffic. Keep the cap intentional and always attach the handler below.
 */
export const DEFAULT_WS_MAX_PAYLOAD_BYTES = 100 * 1024 * 1024;
/** Until `auth.connect` succeeds a client has nothing larger to say. */
export const PRE_AUTH_WS_MAX_PAYLOAD_BYTES = 64 * 1024;

/**
 * Compression for clients on the network. The gateway keeps its deflate window from frame to frame:
 * a streamed update repeats most of the one before it, and most are far under 1 KB. A 16 KB window
 * and memLevel 7 bound what each socket holds (about 128 KB of zlib state) at nearly the full ratio.
 * A shared window can leak a secret through frame lengths, so `wire-secrets.ts` keeps credentials out
 * of it. Clients keep none: their frames carry sign-in tokens, and shipped clients cannot exempt one.
 */
const NETWORK_COMPRESSION = {
  clientNoContextTakeover: true,
  serverMaxWindowBits: 14,
  threshold: 0,
  zlibDeflateOptions: { level: 6, memLevel: 7 },
} satisfies ServerOptions['perMessageDeflate'];

const LOOPBACK = /^(?:::ffff:)?127\.|^::1$/;

/**
 * A proxy on this machine (Tailscale Serve) makes remote clients look local, so its X-Forwarded-For
 * decides for them. Anyone can send that header: use this for compression and pacing, never for trust.
 */
export function isSameHost({ socket, headers }: IncomingMessage): boolean {
  const { remoteAddress, localAddress } = socket;
  if (remoteAddress && !LOOPBACK.test(remoteAddress) && remoteAddress !== localAddress)
    return false;
  const forwardedFor = headers['x-forwarded-for'];
  if (!forwardedFor) return true;
  const canonical = (address: string) => normalizePeerIp(address) ?? address;
  const own = new Set(
    Object.values(networkInterfaces()).flatMap((nic) => nic?.map((n) => canonical(n.address))),
  );
  return String(forwardedFor)
    .split(',')
    .map((entry) => canonical(entry.trim()))
    .every((address) => !address || LOOPBACK.test(address) || own.has(address));
}

/** The socket starts with the pre-auth frame limit; `liftPreAuthPayloadLimit` ends it. */
export function webSocketLimits(httpServer: HttpServer, maxPayload: number): ServerOptions {
  // Runs before ws negotiates: compressing for a client on this machine only costs CPU.
  httpServer.prependListener('upgrade', (request) => {
    if (isSameHost(request)) delete request.headers['sec-websocket-extensions'];
  });
  return {
    maxPayload: Math.min(maxPayload, PRE_AUTH_WS_MAX_PAYLOAD_BYTES),
    perMessageDeflate: NETWORK_COMPRESSION,
  };
}

function setMaxPayload(holder: unknown, bytes: number): void {
  if (
    !holder ||
    typeof holder !== 'object' ||
    typeof Reflect.get(holder, '_maxPayload') !== 'number'
  )
    throw new Error('This ws version keeps its frame limit elsewhere; update ws-limits.ts');
  Reflect.set(holder, '_maxPayload', bytes);
}

/**
 * Lets an authenticated client send frames up to its `maxPayload`. ws has no public way to change the
 * limit of an open socket, so this sets its receiver's own field and fails if that is gone.
 */
export function liftPreAuthPayloadLimit({
  ws,
  authenticated,
  maxPayload = DEFAULT_WS_MAX_PAYLOAD_BYTES,
}: Pick<ClientState, 'ws' | 'authenticated' | 'maxPayload'>): void {
  if (!authenticated) return;
  const receiver: unknown = Reflect.get(ws, '_receiver');
  setMaxPayload(receiver, maxPayload);
  const extensions: unknown = receiver && Reflect.get(Object(receiver), '_extensions');
  const deflate: unknown = extensions && Reflect.get(Object(extensions), 'permessage-deflate');
  if (deflate) setMaxPayload(deflate, maxPayload);
}
