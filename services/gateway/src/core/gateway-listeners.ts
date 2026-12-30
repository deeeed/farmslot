// Opens the gateway's sockets: the configured host, loopback beside a single-interface bind,
// and the optional wss:// listener.
import { createServer, type RequestListener, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { plaintextExposureWarning } from '@farmslot/protocol';

import { startGatewayTlsListener } from './gateway-tls-listener.js';
import {
  getGatewayListenSnapshot,
  isLoopbackGatewayHost,
  normalizeListenHost,
  setGatewayListenAddress,
} from './listen-address.js';

export interface GatewayListenersOptions {
  httpServer: HttpServer;
  requestHandler: RequestListener;
  attachWebSocket: (server: HttpServer) => void;
  host: string | undefined;
  port: number;
}

/** True for one non-loopback interface, such as a Tailscale address: loopback is not covered. */
function bindsOneRemoteInterface(host: string | undefined): boolean {
  const normalized = normalizeListenHost(host);
  if (['0.0.0.0', '::', '[::]'].includes(normalized)) return false;
  return !isLoopbackGatewayHost(normalized);
}

async function listen(server: HttpServer, port: number, host: string | undefined) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server.address() as AddressInfo;
}

/** Resolves with the loopback server it added, if any. */
export async function startGatewayListeners(
  options: GatewayListenersOptions,
): Promise<HttpServer | undefined> {
  const { httpServer, requestHandler, attachWebSocket, host, port } = options;
  const bound = await listen(httpServer, port, host);
  setGatewayListenAddress(bound.address, bound.port);
  console.log(`Gateway daemon listening on ws://${host ?? '0.0.0.0'}:${bound.port}`);

  let loopback: HttpServer | undefined;
  if (bindsOneRemoteInterface(host)) {
    // The CLI, the local node and the local UI dial 127.0.0.1.
    loopback = createServer(requestHandler);
    attachWebSocket(loopback);
    await listen(loopback, bound.port, '127.0.0.1');
    console.log(`Gateway daemon also listening on ws://127.0.0.1:${bound.port}`);
  }
  console.log(`Health check: http://localhost:${bound.port}/health`);

  // Optional wss:// listener (see gateway-tls-listener.ts); ws:// only when no cert.
  await startGatewayTlsListener(requestHandler, attachWebSocket, host);
  const snapshot = getGatewayListenSnapshot();
  const exposure = snapshot && plaintextExposureWarning(snapshot);
  if (exposure) console.warn(`[security] ${exposure.detail}. ${exposure.hint}.`);
  return loopback;
}
