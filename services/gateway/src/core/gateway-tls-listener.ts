// gateway-tls-listener.ts: start the optional wss:// (and https `/health`) listener.
// A hosted HTTPS Command Center can reach this local gateway only over wss://
// (Chrome blocks ws:// from https origins as mixed content). No cert configured
// means ws:// only, unchanged. Best-effort: a TLS misconfiguration must not take
// down the control plane, so it degrades to ws:// with a teaching log.
import type { RequestListener } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';

import {
  gatewayTlsCertCoverage,
  gatewayTlsServerOptions,
  loadGatewayTlsMaterial,
} from './gateway-tls.js';
import { setGatewayTlsListenPort } from './listen-address.js';
import { bindListeners } from './listener-bind.js';

export interface GatewayTlsListenerOptions {
  requestHandler: RequestListener;
  attachWebSocket: (server: HttpsServer) => void;
  host: string | undefined;
  signal: AbortSignal;
}

export async function startGatewayTlsListener(options: GatewayTlsListenerOptions): Promise<void> {
  const { requestHandler, attachWebSocket, host, signal } = options;
  try {
    const tls = loadGatewayTlsMaterial();
    if (!tls) {
      console.log(
        '[tls] disabled (set FARMSLOT_GATEWAY_TLS_CERT/KEY or run `farmslot certs setup`)',
      );
      return;
    }
    const createTlsServer = () => {
      const server = createHttpsServer(gatewayTlsServerOptions(tls), requestHandler);
      attachWebSocket(server);
      return server;
    };
    const reportRemoteFailure = (error: unknown) =>
      console.error(
        `[tls] wss:// serves 127.0.0.1 only; ${host} did not open: ${(error as Error).message}. ` +
          'Fix the TLS config and restart the gateway.',
      );
    const { port, remoteError } = await bindListeners({
      server: createTlsServer(),
      createLoopbackServer: createTlsServer,
      host,
      port: tls.port,
      tls: true,
      signal,
      onLateFailure: reportRemoteFailure,
    });
    setGatewayTlsListenPort(port, gatewayTlsCertCoverage(tls));
    if (remoteError) reportRemoteFailure(remoteError);
    console.log(`Health check (TLS): https://localhost:${port}/health`);
    if (tls.sni) console.log(`[tls] SNI cert ${tls.sni.certPath} serves its own names`);
  } catch (err) {
    console.error(
      `[tls] not started, serving ws:// only. ${(err as Error).message} ` +
        'Fix the TLS config (or run `farmslot certs setup`) and restart the gateway.',
    );
  }
}
