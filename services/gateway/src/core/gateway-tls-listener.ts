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

export async function startGatewayTlsListener(
  requestHandler: RequestListener,
  attachWebSocket: (server: HttpsServer) => void,
  host: string | undefined,
): Promise<void> {
  try {
    const tls = loadGatewayTlsMaterial();
    if (!tls) {
      console.log(
        '[tls] disabled (set FARMSLOT_GATEWAY_TLS_CERT/KEY or run `farmslot certs setup`)',
      );
      return;
    }
    const httpsServer = createHttpsServer(gatewayTlsServerOptions(tls), requestHandler);
    attachWebSocket(httpsServer);
    await new Promise<void>((resolveTls, reject) => {
      httpsServer.once('error', reject);
      httpsServer.listen(tls.port, host, () => {
        httpsServer.off('error', reject);
        resolveTls();
      });
    });
    const bound = httpsServer.address();
    const boundTlsPort = bound && typeof bound === 'object' ? bound.port : tls.port;
    setGatewayTlsListenPort(boundTlsPort, gatewayTlsCertCoverage(tls));
    console.log(`Gateway TLS listening on wss://${host ?? '0.0.0.0'}:${boundTlsPort}`);
    console.log(`Health check (TLS): https://localhost:${boundTlsPort}/health`);
    if (tls.sni) console.log(`[tls] SNI cert ${tls.sni.certPath} serves its own names`);
  } catch (err) {
    console.error(
      `[tls] not started, serving ws:// only. ${(err as Error).message} ` +
        'Fix the TLS config (or run `farmslot certs setup`) and restart the gateway.',
    );
  }
}
