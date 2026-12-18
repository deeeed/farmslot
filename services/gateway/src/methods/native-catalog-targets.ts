import { isAbsolute, join } from 'node:path';

import type {
  NativeSessionCatalogResult,
  NativeSessionExecutionNode,
  Principal,
} from '@farmslot/protocol';

import { loadSlotVars } from '../core/config.js';
import { GatewayMethodError } from '../core/method-error.js';
import { readMachinePoolSnapshot } from '../fleet/machine-pool-snapshot.js';
import { getNode, noteNativeHostState } from '../fleet/machine-registry.js';
import { connectedNodeFreshness } from '../fleet/node-freshness.js';
import { sendNodeRequest } from '../fleet/node-rpc.js';
import { nativeSessionManager } from '../runners/native/manager.js';
import { resolveNativeExecutionNode } from '../runners/native/node.js';
import {
  assertStandaloneAdmin,
  standaloneOwner,
  standaloneOwners,
} from '../security/native-standalone.js';

import { resolveNodeAllowedRoots } from './native-node-dir-roots.js';

export interface StandaloneCatalogTargets {
  executionNodes: NativeSessionExecutionNode[];
  contexts: NativeSessionCatalogResult['contexts'];
  contextMachines: Map<string, string>;
}

function applyNodeMetadataResult(row: NativeSessionExecutionNode, result: unknown): void {
  if (
    !result ||
    typeof result !== 'object' ||
    !('homeDirectory' in result) ||
    typeof result.homeDirectory !== 'string' ||
    !isAbsolute(result.homeDirectory)
  )
    throw new GatewayMethodError(
      'NATIVE_SOURCE_UNAVAILABLE',
      'Execution node did not report an absolute home directory',
    );
  row.homeDirectory = result.homeDirectory;
  if ('hostUpdatePending' in result && result.hostUpdatePending === true)
    row.hostUpdatePending = true;
  if (!('supportsStandaloneDelegation' in result) || result.supportsStandaloneDelegation !== true)
    throw new GatewayMethodError(
      'NATIVE_SOURCE_UNAVAILABLE',
      'Refresh the native host for standalone admin sessions',
    );
}

/** A remote row carries its node's build freshness; its host state refreshes the node record. */
function applyNodeFreshness(row: NativeSessionExecutionNode, result: unknown): void {
  const machine = row.executionNodeId;
  const hostRuntimeVersion =
    result && typeof result === 'object' && 'hostRuntimeVersion' in result
      ? result.hostRuntimeVersion
      : undefined;
  noteNativeHostState(machine, {
    nativeHostSkew: row.hostUpdatePending === true,
    ...(typeof hostRuntimeVersion === 'string'
      ? { nativeHostRuntimeVersion: hostRuntimeVersion }
      : {}),
  });
  const node = getNode(machine);
  if (!node) return;
  const { freshness, freshnessReason } = connectedNodeFreshness(machine, node);
  row.freshness = freshness;
  row.freshnessReason = freshnessReason;
}

async function populateTargetContexts(
  snapshot: ReturnType<typeof readMachinePoolSnapshot>,
  row: NativeSessionExecutionNode,
  supportsProfiles: boolean,
  contexts: NativeSessionCatalogResult['contexts'],
  contextMachines: Map<string, string>,
): Promise<void> {
  const home = row.homeDirectory;
  if (row.unavailableReason || home === undefined) return;
  const machine = row.executionNodeId;
  const modelMachines = (machine === 'local' ? snapshot.localMachines : [machine]).filter(
    (candidate) => snapshot.resolvedByMachine.get(candidate)?.ok,
  );
  const targetPools = modelMachines.flatMap(
    (candidate) => snapshot.entriesByMachine.get(candidate) ?? [],
  );
  const modelMachine = machine === 'local' ? modelMachines[0] : machine;
  if (modelMachine) contextMachines.set(machine, modelMachine);
  contexts.push({
    executionNodeId: machine,
    cwd: home,
    label: 'Home directory',
    supportsProfiles,
  });
  const repoPaths: string[] = [];
  for (const { pool } of targetPools) {
    for (const slot of Array.isArray(pool.slots) ? pool.slots : []) {
      if (!slot.repo) continue;
      const vars = await loadSlotVars(slot.id, snapshot.poolBySlot.get(slot.id) ?? []);
      const cwd =
        slot.repo === '~'
          ? home
          : slot.repo.startsWith('~/')
            ? join(home, slot.repo.slice(2))
            : vars.remoteRepo;
      repoPaths.push(cwd);
      contexts.push({
        executionNodeId: machine,
        cwd,
        label: slot.id,
        slotId: slot.id,
        project: vars.projectName,
        supportsProfiles,
      });
    }
  }
  const allowedRoots = resolveNodeAllowedRoots({
    pools: targetPools.map(({ pool }) => pool),
    repoPaths,
    homeDirectory: home,
    includeHome: true,
  });
  if (allowedRoots.length > 0) row.allowedRoots = allowedRoots;
}

/** Homes are node metadata reads, not native-host launches or username-derived guesses. */
export async function standaloneCatalogTargets(
  reader: Principal,
): Promise<StandaloneCatalogTargets> {
  const assigned = standaloneOwners(reader);
  // Pools describe fleet workspaces; only issued native targets belong in this catalog.
  const machines = new Set(assigned.keys());
  // Independent target probes run together so one slow node cannot serialize the whole catalog.
  const targets = await Promise.all(
    [...machines].map(async (machine) => {
      const row: NativeSessionExecutionNode = { executionNodeId: machine, label: machine };
      try {
        const owner = standaloneOwner(reader, machine);
        const node = machine === 'local' ? undefined : resolveNativeExecutionNode(owner, machine);
        let result: unknown;
        try {
          result = node
            ? await sendNodeRequest(
                node,
                'native.session.metadata',
                { owner },
                { timeout: 5_000, requireSameConnection: true },
              )
            : nativeSessionManager.metadata();
        } catch (error) {
          // A failed target metadata RPC makes that row unavailable, without hiding other machines.
          throw new GatewayMethodError(
            'NATIVE_SOURCE_UNAVAILABLE',
            error instanceof Error ? error.message : String(error),
          );
        }
        if (
          standaloneOwner(reader, machine) !== owner ||
          (node && resolveNativeExecutionNode(owner, machine) !== node)
        )
          throw new GatewayMethodError(
            'NATIVE_SOURCE_UNAVAILABLE',
            'Execution node changed while reading its home',
          );
        applyNodeMetadataResult(row, result);
        if (node) applyNodeFreshness(row, result);
        return {
          row,
          owner,
          node,
          supportsProfiles: !node || node.nativeSessions.supportsProfiles === true,
        };
      } catch (error) {
        assertStandaloneAdmin(reader);
        if (!(error instanceof GatewayMethodError) && !(error instanceof Error && 'code' in error))
          throw error;
        row.unavailableReason = error.message;
        return { row, supportsProfiles: false };
      }
    }),
  );
  const snapshot = readMachinePoolSnapshot();
  const contexts: NativeSessionCatalogResult['contexts'] = [];
  const contextMachines = new Map<string, string>();
  for (const { row, supportsProfiles } of targets) {
    await populateTargetContexts(snapshot, row, supportsProfiles, contexts, contextMachines);
  }
  // Slot metadata also awaits filesystem reads. Fence all targets after the final await.
  for (const { row, owner, node } of targets) {
    if (owner !== undefined && !row.unavailableReason) {
      try {
        if (
          standaloneOwner(reader, row.executionNodeId) !== owner ||
          (node && resolveNativeExecutionNode(owner, row.executionNodeId) !== node)
        )
          throw new GatewayMethodError(
            'NATIVE_SOURCE_UNAVAILABLE',
            'Execution node changed while reading the catalog',
          );
      } catch (error) {
        assertStandaloneAdmin(reader);
        if (!(error instanceof GatewayMethodError) && !(error instanceof Error && 'code' in error))
          throw error;
        row.unavailableReason = error.message;
      }
    }
    if (row.unavailableReason) contextMachines.delete(row.executionNodeId);
  }
  assertStandaloneAdmin(reader);
  const available = new Set(
    targets.filter(({ row }) => !row.unavailableReason).map(({ row }) => row.executionNodeId),
  );
  return {
    executionNodes: targets.map(({ row }) => row),
    contexts: contexts.filter((context) => available.has(context.executionNodeId ?? 'local')),
    contextMachines,
  };
}
