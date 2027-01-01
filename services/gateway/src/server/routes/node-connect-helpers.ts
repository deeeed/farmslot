// node-connect-helpers.ts — Admission probe, version check, validators, and post-connect tasks

import { WebSocket } from 'ws';

import {
  type EventFrame,
  Events,
  type NodeObservationCapabilities,
  peerVersionCompatibility,
  type PeerVersionDeclaration,
  PROTOCOL_VERSION,
} from '@farmslot/protocol';

import { restartBranchWatchesForMachine } from '../../automation/branch-watcher.js';
import { forgetComputerUse, reconcileComputerUse } from '../../computer-use/health.js';
import { GatewayMethodError } from '../../core/method-error.js';
import {
  type ConnectedNode,
  NODE_ADMISSION_PROBE_MS,
  type NodeProbeVerdict,
} from '../../fleet/machine-registry.js';
import {
  isNodeRequestNotAcceptedError,
  isNodeTransportUnavailableError,
  sendNodeRequest,
} from '../../fleet/node-rpc.js';
import { gatewayPeerVersions } from '../../fleet/peer-versions.js';
import {
  sendWatchInstructions,
  shouldAutoStartResourceWatches,
} from '../../fleet/resource-manager.js';
import { watchNodeStorage } from '../../fleet/slot-storage.js';
import { hasStaleOfflineSlots, loadFleetStatus } from '../../fleet/state.js';
import { refreshBranches } from '../../methods/dispatch.js';
import { retryRuntimeCapabilityCleanupOnNode } from '../../methods/runtime-capabilities.js';
import { refreshMachineHealth } from '../../methods/slot-health-refresh.js';
import { resubscribeAgentScreenSessions } from '../../runtime/screen-session.js';
import type { GatewayAuthRuntime } from '../../security/auth.js';
import type { nativeNodeDeclaration } from '../../security/native-node.js';
import { startWatchingActiveSlots } from '../../tasks/watcher.js';
import type { ClientState } from '../client-state.js';

const ENABLE_BRANCH_WATCHERS =
  process.env.FARMSLOT_BRANCH_WATCHERS === '1' || process.env.FARMSLOT_BRANCH_WATCHERS === 'true';

async function refreshConnectedNodeBranches(
  machine: string,
  broadcast: (frame: EventFrame) => void,
  nextEventSeq: () => number,
): Promise<void> {
  const fleet = await loadFleetStatus(true);
  const machineSlots = fleet.slots.filter((slot) => slot.machine === machine && slot.enabled);
  let refreshError: unknown;
  try {
    if (hasStaleOfflineSlots(machine)) {
      await refreshMachineHealth(machine);
    } else if (machineSlots.length > 0) {
      await refreshBranches(machineSlots);
    }
  } catch (err) {
    refreshError = err;
  }
  const refreshedFleet = await loadFleetStatus(true);
  broadcast({
    type: 'event',
    event: Events.FLEET_UPDATED,
    payload: { fleet: refreshedFleet },
    seq: nextEventSeq(),
  });
  if (refreshError) throw refreshError;
}

/** The admission probe budget; FARMSLOT_NODE_ADMISSION_PROBE_MS overrides the 3 s default. */
export function nodeAdmissionProbeMs(): number {
  const configured = Number(process.env.FARMSLOT_NODE_ADMISSION_PROBE_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : NODE_ADMISSION_PROBE_MS;
}

/** How the connected node answers a health check on its own socket (see NodeProbeVerdict). */
export async function probeConnectedNode(node: ConnectedNode): Promise<NodeProbeVerdict> {
  try {
    await sendNodeRequest(
      node,
      'health.check',
      {},
      // Longer than the admission budget: a late NODE_SHUTTING_DOWN still marks the node stopping.
      { timeout: nodeAdmissionProbeMs() * 2, requireSameConnection: true },
    );
    return 'answered';
  } catch (error) {
    if (isNodeRequestNotAcceptedError(error)) return 'stopping';
    // A timeout or a closed socket; any other refusal is still a reply from a live node.
    return isNodeTransportUnavailableError(error) ? 'silent' : 'answered';
  }
}

export function assertNodeVersionCompatibility(
  machine: string,
  peerVersions: PeerVersionDeclaration,
  broadcast: (frame: EventFrame) => void,
  nextEventSeq: () => number,
) {
  const compatibility = peerVersionCompatibility(
    gatewayPeerVersions,
    peerVersions,
    'gateway',
    `node ${machine}`,
  );
  if (compatibility.compatible === false) {
    if (compatibility.status === 'invalid')
      throw new GatewayMethodError('INVALID_PARAMS', compatibility.reason!);
    broadcast({
      type: 'event',
      event: Events.NODE_VERSION_MISMATCH,
      payload: {
        machine,
        nodeVersion: peerVersions.protocolVersion,
        gatewayVersion: PROTOCOL_VERSION,
        reason: compatibility.reason,
      },
      seq: nextEventSeq(),
    });
    throw new GatewayMethodError('PROTOCOL_INCOMPATIBLE', compatibility.reason!, {
      userAction: 'Update the peer below the declared supported minimum, then reconnect.',
    });
  }
  return compatibility;
}

export function normalizeObservationCapabilities(
  caps: NodeObservationCapabilities | undefined,
): NodeObservationCapabilities {
  return {
    ...(caps?.workers === 1 ? { workers: 1 as const } : {}),
    ...(caps?.files === 1 ? { files: 1 as const } : {}),
    ...(caps?.fileAppends === 1 ? { fileAppends: 1 as const } : {}),
    ...(caps?.workspace === 1 ? { workspace: 1 as const } : {}),
    ...(caps?.textReads === 1 ? { textReads: 1 as const } : {}),
    ...(caps?.batchReads === 1 ? { batchReads: 1 as const } : {}),
    ...(caps?.runnerAccounts === 1 ? { runnerAccounts: 1 as const } : {}),
    ...(caps?.accountResets === 1 ? { accountResets: 1 as const } : {}),
    ...(caps?.storage === 1 ? { storage: 1 as const } : {}),
  };
}

export function buildNativeAuthority(
  authRuntime: GatewayAuthRuntime,
  state: ClientState,
  machine: string,
  principalId: string | undefined,
  nativeSessions: ReturnType<typeof nativeNodeDeclaration>,
) {
  const authentication = state.authentication ? { ...state.authentication } : undefined;
  const registeredClientKind = state.clientKind;
  if (!nativeSessions || !principalId || authentication?.kind !== 'credential') return undefined;
  return {
    principalId,
    valid: () => {
      if (
        !state.authenticated ||
        state.authentication?.kind !== 'credential' ||
        state.authentication.credentialId !== authentication.credentialId ||
        state.clientKind !== registeredClientKind ||
        state.ws.readyState !== WebSocket.OPEN
      )
        return false;
      const current = authRuntime.resolver.resolveSessionPrincipal({
        authenticated: true,
        authentication,
        clientKind: 'node',
      });
      return (
        current.ok &&
        current.principal.id === principalId &&
        current.principal.subject.type === 'node' &&
        current.principal.subject.machine === machine &&
        current.principal.subject.nativeOwnerPrincipalId === nativeSessions.ownerPrincipalId
      );
    },
  };
}

export function buildSessionValidator(
  authRuntime: GatewayAuthRuntime,
  state: ClientState,
  machine: string,
  principalId: string | undefined,
): () => boolean {
  const authentication = state.authentication ? { ...state.authentication } : undefined;
  return () => {
    if (
      !state.authenticated ||
      state.ws.readyState !== WebSocket.OPEN ||
      state.authentication?.kind !== authentication?.kind ||
      (state.authentication?.kind === 'credential' &&
        authentication?.kind === 'credential' &&
        state.authentication.credentialId !== authentication.credentialId)
    )
      return false;
    const current = authRuntime.resolver.resolveSessionPrincipal(state);
    return (
      authRuntime.resolver.isSoloMode() ||
      (current.ok &&
        current.principal.id === principalId &&
        current.principal.subject.type === 'node' &&
        current.principal.subject.machine === machine)
    );
  };
}

export function schedulePostConnectSubscriptions(
  machine: string,
  state: ClientState,
  broadcast: (frame: EventFrame) => void,
  nextEventSeq: () => number,
): void {
  forgetComputerUse(machine);
  if (state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(
      JSON.stringify({
        type: 'req',
        id: `auto-metrics-${machine}`,
        method: 'system.metrics.subscribe',
        params: { intervalMs: 30_000 },
      }),
    );
    state.ws.send(
      JSON.stringify({
        type: 'req',
        id: `auto-tmux-workers-${machine}`,
        method: 'tmux.worker.watch.start',
        params: { intervalMs: 2_000 },
      }),
    );
  }
  // Which checkouts are mounted comes first: everything below reads only the available ones.
  void watchNodeStorage(machine).then(() =>
    startMachineSlotObservations(machine, broadcast, nextEventSeq),
  );
}

function startMachineSlotObservations(
  machine: string,
  broadcast: (frame: EventFrame) => void,
  nextEventSeq: () => number,
): void {
  // Refresh this machine's slot branches now that node exec is available.
  refreshConnectedNodeBranches(machine, broadcast, nextEventSeq).catch((err) => {
    console.warn(`[server] branch refresh on node connect failed: ${(err as Error).message}`);
  });
  if (shouldAutoStartResourceWatches()) {
    sendWatchInstructions(machine).catch((err) => {
      console.log(
        `[server] failed to send resource watches for ${machine}: ${(err as Error).message}`,
      );
    });
  }
  if (ENABLE_BRANCH_WATCHERS) {
    restartBranchWatchesForMachine(machine).catch((err) => {
      console.log(
        `[server] failed to restart branch watches for ${machine}: ${(err as Error).message}`,
      );
    });
  }
  reconcileComputerUse(machine).catch((err) => {
    console.warn(`[server] computer-use probe on ${machine} failed: ${(err as Error).message}`);
  });
  retryRuntimeCapabilityCleanupOnNode(machine).catch((err) => {
    console.log(
      `[server] failed to retry capability cleanup for ${machine}: ${(err as Error).message}`,
    );
  });
  startWatchingActiveSlots({ machine }).catch((err) => {
    console.log(
      `[server] failed to restart task watches for ${machine}: ${(err as Error).message}`,
    );
  });
  resubscribeAgentScreenSessions(machine).catch((err) => {
    console.log(
      `[server] failed to resub screen sessions for ${machine}: ${(err as Error).message}`,
    );
  });
}
