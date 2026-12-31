// node-connect.ts — Node agent registration and post-connect reconciliation

import { WebSocket } from 'ws';

import {
  Events,
  nodeLinkCapabilities,
  type NodeObservationCapabilities,
  type NodeRegistrationParams,
  type PeerVersionDeclaration,
  PROTOCOL_VERSION,
  type RecipeRuntimeCapabilityDeclaration,
} from '@farmslot/protocol';
import { isNodeFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { GatewayMethodError } from '../../core/method-error.js';
import { admitNodeConnection, getNode, registerNode } from '../../fleet/machine-registry.js';
import { nodeBuildFacts, nodeNativeHostFacts } from '../../fleet/node-build-facts.js';
import { connectedNodeFreshness, refreshNodeFreshness } from '../../fleet/node-freshness.js';
import { markMachineOnline } from '../../fleet/node-health.js';
import { isNodeSocketStopping } from '../../fleet/node-rpc.js';
import { gatewayBuild, gatewayPeerVersions } from '../../fleet/peer-versions.js';
import { noteFleetNodeConnected } from '../../health/fleet-health.js';
import { holdUnapprovedNode } from '../../node-enrollment/service.js';
import { nativeConversations } from '../../resources/native-conversations.js';
import { nativeObservations } from '../../resources/native-observations.js';
import { rememberNativeExecutionNode } from '../../runners/native/execution-nodes.js';
import { requireNodeSession } from '../../security/auth.js';
import {
  assertNativeMachineAssignment,
  nativeNodeDeclaration,
} from '../../security/native-node.js';
import { assertNodeMachineBinding } from '../../security/node-identity.js';

import {
  assertNodeVersionCompatibility,
  buildNativeAuthority,
  buildSessionValidator,
  nodeAdmissionProbeMs,
  normalizeObservationCapabilities,
  probeConnectedNode,
  schedulePostConnectSubscriptions,
} from './node-connect-helpers.js';
import type { RouteMethodContext } from './types.js';

interface NodeConnectParams {
  machine: string;
  pid: number;
  protocolVersion?: string;
  minimumProtocolVersion?: string;
  runtimeVersion?: string;
  minimumRuntimeVersion?: string;
  capabilities?: RecipeRuntimeCapabilityDeclaration[];
  gatewayUrl?: unknown;
  execCancellation?: unknown;
  taskRuntime?: unknown;
  conditionalWrites?: unknown;
  terminalInputSequence?: unknown;
  observationCapabilities?: NodeObservationCapabilities;
  nativeSessions?: unknown;
  farmPaths?: unknown;
  nodeLink?: unknown;
  buildSha?: unknown;
  builtAt?: unknown;
  runtimeBuild?: unknown;
  nativeHostRuntimeVersion?: unknown;
  nativeHostSkew?: unknown;
  nativeHostRuntimeBuild?: unknown;
  nativeHostEvalCapsuleVersion?: unknown;
  nativeHostEvalCapsuleIncompatible?: unknown;
  resolvesSimulatorViewer?: unknown;
}

/** The build, native-host and simulator-viewer facts a node reported; malformed values are dropped, not trusted. */
function nodeRegistrationFacts(params: NodeConnectParams): NodeRegistrationParams {
  return {
    ...nodeBuildFacts(params),
    ...nodeNativeHostFacts(params),
    ...(params.resolvesSimulatorViewer === true ? { resolvesSimulatorViewer: true } : {}),
  };
}

function nodeCredentialId({ authentication }: RouteMethodContext['state']): string | undefined {
  return authentication?.kind === 'credential' ? authentication.credentialId : undefined;
}

function completeNodeRegistration(
  params: NodeConnectParams,
  peerVersions: PeerVersionDeclaration,
  compatibility: ReturnType<typeof assertNodeVersionCompatibility>,
  farmPaths: unknown,
  admission: Extract<Awaited<ReturnType<typeof admitNodeConnection>>, { kind: 'admitted' }>,
  context: RouteMethodContext,
): Record<string, unknown> {
  const { authRuntime, broadcast, nextEventSeq, state } = context;
  const { machine, pid, capabilities, gatewayUrl, execCancellation, taskRuntime } = params;
  requireNodeSession(authRuntime, state);
  assertNodeMachineBinding(authRuntime, state, machine);
  const resolved = authRuntime.resolver.resolveSessionPrincipal(state);
  assertNativeMachineAssignment(
    machine,
    resolved.ok ? resolved.principal : undefined,
    authRuntime.store.snapshot().principals,
  );
  const nativeSessions = nativeNodeDeclaration(
    params.nativeSessions,
    machine,
    resolved.ok ? resolved.principal : undefined,
    state.authentication?.kind === 'credential',
  );
  if (nativeSessions) rememberNativeExecutionNode(machine, nativeSessions);
  const nativeObservationExecutables = nativeObservations.registrationExecutables(
    machine,
    nativeSessions,
  );
  const principalId = resolved.ok ? resolved.principal.id : undefined;
  const nativeAuthority = buildNativeAuthority(
    authRuntime,
    state,
    machine,
    principalId,
    nativeSessions,
  );
  const nodeLink = nodeLinkCapabilities(params.nodeLink);
  const nodePrincipal =
    resolved.ok && resolved.principal.subject.type === 'node'
      ? { principalId: resolved.principal.id, generation: resolved.principal.generation ?? 0 }
      : undefined;
  const previousNativeNode = getNode(machine);
  if (previousNativeNode && previousNativeNode.ws !== state.ws)
    nativeConversations.disconnectNode(previousNativeNode.ws);

  registerNode(
    machine,
    pid,
    state.ws,
    params.protocolVersion,
    PROTOCOL_VERSION,
    nativeSessions,
    nativeAuthority,
    typeof gatewayUrl === 'string' ? gatewayUrl : undefined,
    execCancellation === true,
    normalizeObservationCapabilities(params.observationCapabilities),
    buildSessionValidator(authRuntime, state, machine, principalId),
    params.conditionalWrites === true,
    params.terminalInputSequence === true,
    {
      node: { ...peerVersions, ...nodeRegistrationFacts(params) },
      ...(isNodeFarmPaths(farmPaths) ? { farmPaths } : {}),
      gateway: gatewayPeerVersions,
      nodeLink,
      nodePrincipal,
      credentialId: nodeCredentialId(state),
      ...(taskRuntime === 1 ? { taskRuntime: 1 as const } : {}),
    },
  );
  if (admission.replaced)
    console.warn(
      `[node] replaced node ${machine} pid ${admission.replaced.pid} (${admission.replaced.verdict}) with pid ${pid}`,
    );
  admission.terminateAfterRegister?.terminate();
  nativeConversations.reconcile();
  nativeObservations.registrationChanged(
    machine,
    nativeSessions?.ownerPrincipalId,
    previousNativeNode?.ws,
    nativeObservationExecutables && {
      connection: state.ws,
      executables: nativeObservationExecutables,
    },
  );
  markMachineOnline(machine, capabilities);
  const { freshness, freshnessReason } =
    refreshNodeFreshness(machine) ?? connectedNodeFreshness(machine, peerVersions);
  if (freshness === 'behind' || freshness === 'ahead')
    console.warn(
      `[node] ${machine} is ${freshness} the gateway: ${freshnessReason} (${compatibility.status})`,
    );
  console.log(
    `Node connected: ${machine} (pid ${pid}) v=${params.protocolVersion ?? 'unknown'}; compatibility ${compatibility.status}`,
  );
  broadcast({
    type: 'event',
    event: Events.NODE_CONNECTED,
    payload: {
      machine,
      pid,
      ...peerVersions,
      versionMatch: compatibility.compatible,
      compatibilityReason: compatibility.reason,
      capabilities,
    },
    seq: nextEventSeq(),
  });
  noteFleetNodeConnected(machine);
  schedulePostConnectSubscriptions(machine, state, broadcast, nextEventSeq);
  return {
    registered: true,
    ...gatewayPeerVersions,
    ...gatewayBuild,
    ...(nodeLink ? { nodeLink } : {}),
    ...(nativeObservationExecutables ? { nativeObservationExecutables } : {}),
  };
}

export async function handleNodeConnect(p: unknown, context: RouteMethodContext): Promise<unknown> {
  const { authRuntime, broadcast, nextEventSeq, state } = context;
  requireNodeSession(authRuntime, state);
  const params = p as NodeConnectParams;
  const { machine, pid } = params;
  assertNodeMachineBinding(authRuntime, state, machine);
  const peerVersions: PeerVersionDeclaration = {
    protocolVersion: params.protocolVersion,
    minimumProtocolVersion: params.minimumProtocolVersion,
    runtimeVersion: params.runtimeVersion,
    minimumRuntimeVersion: params.minimumRuntimeVersion,
  };
  const resolved = authRuntime.resolver.resolveSessionPrincipal(state);
  assertNativeMachineAssignment(
    machine,
    resolved.ok ? resolved.principal : undefined,
    authRuntime.store.snapshot().principals,
  );
  const compatibility = assertNodeVersionCompatibility(
    machine,
    peerVersions,
    broadcast,
    nextEventSeq,
  );
  if (
    holdUnapprovedNode(
      resolved.ok ? resolved.principal : undefined,
      state.ws,
      params.runtimeVersion,
    )
  )
    return { registered: false, pending: true, ...gatewayPeerVersions, ...gatewayBuild };
  if (params.nativeSessions !== undefined && state.authentication?.kind !== 'credential')
    console.warn('[native node] declaration ignored: issued node credential required');
  nativeNodeDeclaration(
    params.nativeSessions,
    machine,
    resolved.ok ? resolved.principal : undefined,
    state.authentication?.kind === 'credential',
  );
  if (params.farmPaths !== undefined && !isNodeFarmPaths(params.farmPaths))
    throw new Error('Invalid node FarmPaths report');

  const admission = await admitNodeConnection(
    machine,
    pid,
    state.ws,
    {
      probe: probeConnectedNode,
      isStopping: isNodeSocketStopping,
      budgetMs: nodeAdmissionProbeMs(),
    },
    nodeCredentialId(state),
  );
  if (admission.kind === 'refused')
    throw new GatewayMethodError(admission.code, admission.message, {
      userAction:
        admission.code === 'NODE_ALREADY_CONNECTED'
          ? `Stop the duplicate node process for ${machine} (this one, or pid ${admission.incumbentPid}): only one node per machine may connect.`
          : 'Reconnect shortly.',
    });
  admission.release();
  if (state.ws.readyState !== WebSocket.OPEN)
    throw new GatewayMethodError(
      'NODE_TRANSPORT_UNAVAILABLE',
      `Node ${machine} closed while it was admitted`,
    );
  return completeNodeRegistration(
    params,
    peerVersions,
    compatibility,
    params.farmPaths,
    admission,
    context,
  );
}
