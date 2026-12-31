// Opens one transport's sockets (ws:// or wss://). Beside a bind on a single remote interface it
// opens 127.0.0.1 first, so the CLI, the local node and local proxies work even while that
// interface has no address yet, as when the gateway starts before Tailscale.
import type { Server as HttpServer } from 'node:http';
import { type AddressInfo, createServer as createNetServer, isIP, type Server } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

import type { GatewayListener } from '@farmslot/protocol';

import { listenerScope, normalizeListenHost, setGatewayListeners } from './listen-address.js';

const RETRY_MS = 5_000;

export interface BindListenersOptions {
  /** Listens on `host`, the configured bind. */
  server: HttpServer;
  /** Builds the 127.0.0.1 server; called only when `host` is one remote interface. */
  createLoopbackServer: () => HttpServer;
  host: string | undefined;
  port: number;
  tls: boolean;
  /** Ends the wait for a missing address. */
  signal: AbortSignal;
  /** The remote address appeared after this function returned, but opening it failed. */
  onLateFailure: (error: unknown) => void;
}

export interface BoundListeners {
  port: number;
  /** Why the remote address did not open, unless it is only missing. 127.0.0.1 is open. */
  remoteError?: Error;
}

async function listen(server: Server, port: number, host: string | undefined) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server.address() as AddressInfo;
}

const isMissingAddress = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException).code === 'EADDRNOTAVAIL';

/**
 * The address `host` names, or null while this machine does not have it. Asked of a throwaway
 * socket, because the WebSocket server attached to the real one logs every failed listen.
 */
async function currentAddress(host: string): Promise<string | null> {
  const probe = createNetServer();
  try {
    const { address } = await listen(probe, 0, host);
    probe.close();
    return isIP(host) ? host : address;
  } catch (error) {
    if (isMissingAddress(error)) return null;
    throw error;
  }
}

/** Opens what it can now; a missing remote address is retried in the background until `signal`. */
export async function bindListeners(options: BindListenersOptions): Promise<BoundListeners> {
  const { server, host, tls, signal } = options;
  const name = tls ? 'Gateway TLS' : 'Gateway daemon';
  const configuredHost = normalizeListenHost(host);
  const describe = (address: string, port: number, state: GatewayListener['state']) => ({
    host: address,
    port,
    tls,
    scope: listenerScope(address),
    state,
  });
  const logListening = (address: string, port: number) =>
    console.log(`${name} listening on ${tls ? 'wss' : 'ws'}://${address}:${port}`);

  if (listenerScope(configuredHost) !== 'interface') {
    const bound = await listen(server, options.port, host);
    setGatewayListeners(tls, [describe(bound.address, bound.port, 'listening')]);
    logListening(configuredHost, bound.port);
    return { port: bound.port };
  }

  // Resolved before loopback serves: a host that can never bind fails startup before a health
  // check could take the gateway for running.
  const firstAddress = await currentAddress(configuredHost);
  const { port } = await listen(options.createLoopbackServer(), options.port, '127.0.0.1');
  const loopback = describe('127.0.0.1', port, 'listening');
  setGatewayListeners(tls, [loopback, describe(configuredHost, port, 'waiting')]);
  logListening('127.0.0.1', port);

  /** False while the address is missing. */
  const openRemote = async (address: string | null): Promise<boolean> => {
    if (address === null) return false;
    let bound: AddressInfo;
    try {
      bound = await listen(server, port, address);
    } catch (error) {
      // The interface went away since the address was read.
      if (isMissingAddress(error)) return false;
      throw error;
    }
    if (signal.aborted) {
      server.close();
      return true;
    }
    setGatewayListeners(tls, [loopback, describe(bound.address, port, 'listening')]);
    logListening(configuredHost, port);
    return true;
  };
  const retryRemote = async (): Promise<void> => {
    do await delay(RETRY_MS, undefined, { signal });
    while (!(await openRemote(await currentAddress(configuredHost))));
  };

  // Without wss:// on the remote address the gateway goes on. Without ws:// it stops, and until then
  // it must still count as configured for remote access.
  const dropRemote = () => {
    if (tls) setGatewayListeners(tls, [loopback]);
  };

  try {
    if (await openRemote(firstAddress)) return { port };
  } catch (error) {
    dropRemote();
    return { port, remoteError: error as Error };
  }
  console.warn(
    `${name} is waiting for ${configuredHost}: this machine does not have that address. ` +
      `127.0.0.1:${port} keeps serving; retrying every ${RETRY_MS / 1000} s.`,
  );
  void retryRemote().catch((error: unknown) => {
    // An abort during the wait rejects the delay: the gateway is stopping.
    if (signal.aborted) return;
    dropRemote();
    options.onLateFailure(error);
  });
  return { port };
}
