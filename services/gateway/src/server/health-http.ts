import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';

import { isGatewayDraining } from '../core/gateway-drain.js';
import { getGatewayListenSnapshot } from '../core/listen-address.js';
import type { BackgroundHostStatus } from '../host-services/background/client.js';

// Lets a client that reaches this process by two addresses, such as a UI server's proxy and the
// gateway's own port, check that both lead here before it sends a credential.
const INSTANCE = randomUUID();

/** `/health` and `/api/health`. Unauthenticated: the process state only; gateway.doctor carries the failure detail. */
export function serveHealth(
  res: ServerResponse,
  { state, since, restarts }: BackgroundHostStatus,
): void {
  const listen = getGatewayListenSnapshot();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      status: 'ok',
      instance: INSTANCE,
      uptime: process.uptime(),
      background: { state, since, restarts },
      draining: isGatewayDraining(),
      ...(listen ? { listen } : {}),
    }),
  );
}
