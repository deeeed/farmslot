// `auth.connect`: a single-use ticket for a key-bound session, or a token as before (ADR-087).
import type { IncomingMessage } from 'node:http';

import {
  type GatewayAuthClientKind,
  type GatewayAuthConnectParams,
  Methods,
} from '@farmslot/protocol';
import type { PerformanceLabels } from '@farmslot/protocol/performance';

import { GatewayMethodError } from '../core/method-error.js';
import { gatewayPerformance } from '../observability/performance.js';

import {
  authenticateGatewayClient,
  authRateLimitApplies,
  type GatewayAuthResult,
  type GatewayAuthRuntime,
  resolveRequestIp,
} from './auth.js';
import { assertBearerSession, checkDpopProof, socketTarget, spendDpopProof } from './dpop.js';
import { invalidProof } from './dpop-proof.js';

export interface SocketAuthResult extends GatewayAuthResult {
  ticket?: true;
}

/** Throws a `GatewayMethodError` for what concerns the device key; the rest is in the result. */
export async function authenticateSocket(
  runtime: GatewayAuthRuntime,
  params: GatewayAuthConnectParams,
  req: IncomingMessage,
): Promise<SocketAuthResult> {
  const clientIp = resolveRequestIp(req, runtime.store.env);
  if (params.ticket !== undefined || params.dpop !== undefined)
    return redeemTicket(runtime, params, req.headers.host, clientIp);
  return authenticateGatewayClient({
    runtime,
    connectParams: params,
    clientIp,
    admit: async (reference) => {
      if (reference?.kind !== 'person-session') return;
      const { personSessions } = runtime.store.snapshot();
      await assertBearerSession(
        runtime.dpop,
        personSessions.find(({ id }) => id === reference.sessionId),
      );
    },
  });
}

/** Synchronous from the ticket's lookup to its deletion, so two sockets cannot both win. */
function redeemTicket(
  runtime: GatewayAuthRuntime,
  { clientKind, ticket, dpop: compact, token, password }: GatewayAuthConnectParams,
  host: string | undefined,
  clientIp: string,
): SocketAuthResult {
  if (typeof ticket !== 'string' || !ticket || token !== undefined || password !== undefined)
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'auth.connect takes ticket and dpop together, without token or password.',
    );
  const { dpop, limiter } = runtime;
  const limited = authRateLimitApplies(runtime, clientIp);
  const refused = limited ? limiter.check(clientIp) : null;
  if (refused) return refused;
  try {
    const proof = checkDpopProof(dpop, compact, socketTarget(Methods.AUTH_CONNECT, host), ticket);
    const grant = dpop.tickets.redeem(ticket, (held) => {
      if (held.clientKind !== clientKind) throw invalidProof('its ticket is for another client');
      if (held.jkt !== proof.jkt)
        throw new GatewayMethodError(
          'AUTH_DPOP_KEY_MISMATCH',
          'This connection ticket belongs to another device key. Sign in again.',
        );
      spendDpopProof(dpop, proof);
    });
    if (!grant)
      throw new GatewayMethodError(
        'AUTH_TICKET_INVALID',
        'This connection ticket is no longer valid. Request a new one.',
      );
    // The session may have been revoked since the ticket was issued.
    const resolved = runtime.resolver.resolveSessionPrincipal({
      authenticated: true,
      authentication: grant.authentication,
    });
    if (!resolved.ok) {
      if (limited) limiter.recordFailure(clientIp);
      return { ok: false, reason: resolved.reason };
    }
    limiter.reset(clientIp);
    return {
      ok: true,
      mode: 'token',
      ticket: true,
      authentication: grant.authentication,
      principal: resolved.principal,
    };
  } catch (error) {
    if (limited && !(error instanceof GatewayMethodError && error.code === 'AUTH_DPOP_BUSY'))
      limiter.recordFailure(clientIp);
    throw error;
  }
}

type AuthConnectMethod = NonNullable<PerformanceLabels['auth_method']>;

function connectMethod(result: SocketAuthResult): AuthConnectMethod {
  if (result.ticket) return 'ticket';
  if (!result.authentication) return 'none';
  if (result.authentication.kind === 'person-session') return 'person-token';
  return result.principal?.subject.type === 'node' ? 'node' : 'service';
}

/** Logs and counts one successful `auth.connect`. `required` mode waits until `person-token` stays at zero. */
export function recordAuthConnect(
  clientKind: GatewayAuthClientKind,
  result: SocketAuthResult,
): void {
  const method = connectMethod(result);
  console.log(`[auth] ${clientKind} authenticated using ${method}`);
  gatewayPerformance.increment('farmslot_auth_connects_total', {
    client_kind: clientKind,
    auth_method: method,
  });
}
