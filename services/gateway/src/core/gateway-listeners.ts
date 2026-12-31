// Opens the gateway's sockets: the configured host, loopback beside a single-interface bind,
// and the optional wss:// listener.
import { createServer, type RequestListener, type Server as HttpServer } from 'node:http';

import { plaintextExposureWarning } from '@farmslot/protocol';

import { startGatewayTlsListener } from './gateway-tls-listener.js';
import { getGatewayListenSnapshot, setGatewayListenAddress } from './listen-address.js';
import { bindListeners } from './listener-bind.js';

export interface GatewayListenersOptions {
  /** Serves the configured host; its WebSocket server is already attached. */
  httpServer: HttpServer;
  requestHandler: RequestListener;
  attachWebSocket: (server: HttpServer) => void;
  host: string | undefined;
  port: number;
  /** Stops waiting for a missing address when the gateway shuts down. */
  signal: AbortSignal;
  /** The configured host failed to open after startup, for a reason other than a missing address. */
  onFatalError: (error: unknown) => void;
}

export async function startGatewayListeners(options: GatewayListenersOptions): Promise<void> {
  const { httpServer, requestHandler, attachWebSocket, host, signal } = options;
  setGatewayListenAddress(host, options.port);
  const { port, remoteError } = await bindListeners({
    server: httpServer,
    createLoopbackServer: () => {
      const server = createServer(requestHandler);
      attachWebSocket(server);
      return server;
    },
    host,
    port: options.port,
    tls: false,
    signal,
    onLateFailure: options.onFatalError,
  });
  if (remoteError) throw remoteError;
  console.log(`Health check: http://localhost:${port}/health`);

  // Optional wss:// listener (see gateway-tls-listener.ts); ws:// only when no cert.
  await startGatewayTlsListener({ requestHandler, attachWebSocket, host, signal });
  const snapshot = getGatewayListenSnapshot();
  const exposure = snapshot && plaintextExposureWarning(snapshot);
  if (exposure) console.warn(`[security] ${exposure.detail}. ${exposure.hint}.`);
}
