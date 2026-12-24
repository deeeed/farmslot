import type { WebSocket } from 'ws';

import { GatewayMethodError } from '../core/method-error.js';
import { isReplacedNodeSocket } from '../fleet/machine-registry.js';

import type { GatewayAuthRuntime, GatewayAuthSession } from './auth.js';

/**
 * The machine a node session's credential was issued for (ADR-084 slice 1). The solo-mode local
 * node presents no credential and is bound to none: it only exists on a loopback-only gateway.
 */
function credentialMachine(
  runtime: GatewayAuthRuntime,
  session: GatewayAuthSession,
): string | undefined {
  if (!session.authentication) return undefined;
  const resolved = runtime.resolver.resolveSessionPrincipal(session);
  return resolved.ok && resolved.principal.subject.type === 'node'
    ? resolved.principal.subject.machine
    : undefined;
}

/** A credential registers the machine it was issued for, and no other. */
export function assertNodeMachineBinding(
  runtime: GatewayAuthRuntime,
  session: GatewayAuthSession,
  machine: string,
): void {
  if (!session.authentication) return;
  const issued = credentialMachine(runtime, session);
  if (issued === machine) return;
  throw new GatewayMethodError(
    'AUTH_FORBIDDEN',
    `This node credential was issued for machine ${JSON.stringify(issued)}, not ${JSON.stringify(machine)}`,
    {
      userAction: `Start this node with MACHINE_NAME=${issued}, or issue it a credential for ${machine}: farmslot credential issue --principal <node-principal> --subject node --machine ${machine} --secret-file <private-node-file>`,
    },
  );
}

/**
 * Whether a session may answer a request the gateway sent to `target`. Request ids are guessable,
 * so another machine's node must not settle it. The connection that accepted the request may, also
 * once replaced: a stopping node still closes out its commands. So may the machine's next
 * connection, also before it has registered. `claimed` is the machine the frame names, if any.
 */
export function mayAnswerNodeRequest(
  runtime: GatewayAuthRuntime,
  session: GatewayAuthSession & { ws: WebSocket },
  target: { machine: string; ws: WebSocket } | undefined,
  claimed?: string,
): boolean {
  if (!target) return true;
  if (claimed !== undefined && claimed !== target.machine) return false;
  if (target.ws === session.ws) return true;
  if (isReplacedNodeSocket(session.ws)) return false;
  return !session.authentication || credentialMachine(runtime, session) === target.machine;
}
