import path from 'node:path';

import {
  NODE_LINK_LIMITS,
  NodeLinkFailure,
  type NodeLinkOperationRequest,
} from '@farmslot/protocol';

import { assertCleanupCurrent, trackCleanupCommand } from '../core/cleanup-scope.js';
import type { SlotVars } from '../core/config.js';
import { readSlotRow, SLOT_PHASE_RELEASING, SLOT_RELEASING_SINCE } from '../core/state.js';
import {
  recordSnapshotWriteFence,
  type SnapshotWriteFenceRecord,
} from '../review/snapshot-write-fence.js';
import { currentSessionOriginator } from '../security/work-originator.js';

import { getNode } from './machine-registry.js';
import { createNodeLinkCommandId, invokeNodeLink } from './node-link.js';
import { NodeExecUnconfirmedError, NodeTransportUnavailableError } from './node-rpc.js';

const slotFence = (row: Readonly<Record<string, unknown>> | null) =>
  JSON.stringify([
    row?.slot_epoch,
    row?.current_run_id ?? null,
    row?.handoff_run_id ?? null,
    row?.cleanup_run_id ?? null,
    row?.phase ?? null,
    row?.[SLOT_RELEASING_SINCE] ?? null,
    row?.cleanup_release_token ?? null,
  ]);

const slotIsReleasing = (row: Readonly<Record<string, unknown>> | null): boolean =>
  row?.phase === SLOT_PHASE_RELEASING || Boolean(row?.[SLOT_RELEASING_SINCE]);

/**
 * Write a review snapshot artifact on a node-link machine with a durable per-command fence
 * persisted BEFORE every `invokeNodeLink` call. A crash before dispatch reconciles cleanly
 * via `ENOENT` in `reconcileNodeLinkIntent`; a crash after dispatch blocks until closeout.
 */
export async function writeSnapshotFileThroughNodeLink(
  vars: SlotVars,
  relativePath: string,
  content: string,
  fenceContext: Pick<SnapshotWriteFenceRecord, 'slotId' | 'artifactDir' | 'key'> & {
    onCommandId?: (commandId: string) => void;
    expectedSlotRow?: Readonly<Record<string, unknown>> | null;
  },
): Promise<{ lastCommandId?: string; mutatedAny: boolean }> {
  assertCleanupCurrent();
  const node = getNode(vars.machine);
  if (!node || !node.observationAuthority?.()) {
    throw new NodeTransportUnavailableError(
      vars.machine,
      !node ? 'not-connected' : 'disconnected',
      'Configured node link is offline.',
      { admitted: false },
    );
  }
  if (
    node.nodeLink?.commands !== 1 ||
    !node.nodePrincipal ||
    !node.nodeLink.operations?.includes('file.write-files') ||
    !node.nodeLink.operations?.includes('file.write-range') ||
    !node.nodeLink.operations?.includes('file.mkdir')
  ) {
    throw new NodeLinkFailure(
      'UNSUPPORTED_OPERATION',
      'Configured node link lacks file write operations.',
      { admitted: false },
    );
  }
  const root = vars.remoteRepo;
  const normalizedRel = path.posix.normalize(relativePath);
  if (
    path.posix.isAbsolute(relativePath) ||
    normalizedRel === '..' ||
    normalizedRel.startsWith('../')
  ) {
    throw new NodeLinkFailure(
      'POLICY_REFUSED',
      'Snapshot write destination must stay inside its workspace.',
      { admitted: false },
    );
  }
  const row = await readSlotRow(vars.slotId);
  if (
    slotIsReleasing(row) ||
    (fenceContext.expectedSlotRow !== undefined &&
      slotFence(row) !== slotFence(fenceContext.expectedSlotRow))
  ) {
    throw new NodeLinkFailure(
      'STALE_AUTHORITY',
      'Slot ownership changed or slot is releasing; refusing snapshot write.',
      { admitted: false },
    );
  }
  const expected = slotFence(fenceContext.expectedSlotRow ?? row);
  const epoch = row?.slot_epoch;
  const runId =
    typeof row?.current_run_id === 'string'
      ? row.current_run_id
      : typeof row?.handoff_run_id === 'string'
        ? row.handoff_run_id
        : undefined;
  const originator = currentSessionOriginator();
  const bytes = Buffer.from(content, 'utf-8');
  let mutatedAny = false;
  let lastCommandId: string | undefined;

  const invokeFenced = async (request: NodeLinkOperationRequest): Promise<void> => {
    const commandId = createNodeLinkCommandId(60_000);
    lastCommandId = commandId;
    await recordSnapshotWriteFence({
      slotId: fenceContext.slotId,
      machine: vars.machine,
      artifactDir: fenceContext.artifactDir,
      key: fenceContext.key,
      commandId,
      transport: 'node-link',
      createdAt: new Date().toISOString(),
      error: `${normalizedRel} write awaiting closeout confirmation`,
    });
    fenceContext.onCommandId?.(commandId);
    const priorMutated = mutatedAny;
    try {
      const receipt = await trackCleanupCommand(
        invokeNodeLink(request, {
          commandId,
          target: { nodeId: vars.machine, resourceId: vars.slotId },
          root,
          authority: {
            requester:
              originator.kind === 'principal'
                ? {
                    principalId: originator.principalId,
                    generation: originator.principalGeneration ?? 0,
                  }
                : { kind: 'system' },
            executor: node.nodePrincipal!,
            grantId: `snapshot-write:${commandId}`,
            approvalId: `framework:${commandId}`,
            approval: 'framework',
            ...(runId && typeof epoch === 'number'
              ? {
                  lease: {
                    runId,
                    contextId: 'workspace',
                    leaseId: `workspace:${vars.slotId}:${epoch}`,
                    generation: String(epoch),
                  },
                }
              : {}),
          },
          assertCurrent: async () => {
            assertCleanupCurrent();
            const latestRow = await readSlotRow(vars.slotId);
            if (
              getNode(vars.machine) !== node ||
              slotIsReleasing(latestRow) ||
              slotFence(latestRow) !== expected
            ) {
              throw new NodeLinkFailure(
                'STALE_AUTHORITY',
                'Workspace or enrolled node changed before snapshot write.',
                { admitted: false },
              );
            }
          },
        }),
      );
      if (receipt.state !== 'completed') {
        throw new NodeLinkFailure(
          receipt.error?.code ?? 'SNAPSHOT_WRITE_FAILED',
          receipt.error?.message ?? 'Node snapshot write did not complete.',
        );
      }
      mutatedAny = true;
    } catch (error) {
      // If an earlier chunk already modified the target file and this subsequent chunk was
      // explicitly refused before admission, mark writerStopped: true (no active writer) while
      // stripping admitted: false so callers do not treat a partial write as untouched.
      if (priorMutated) {
        if (
          error instanceof NodeTransportUnavailableError &&
          !(error instanceof NodeExecUnconfirmedError) &&
          error.admitted === false
        ) {
          throw new NodeTransportUnavailableError(error.machine, error.reason, error.message, {
            cause: error,
            writerStopped: true,
          });
        }
        if (error instanceof NodeLinkFailure && error.details?.admitted === false) {
          throw new NodeLinkFailure(error.code, error.message);
        }
      }
      throw error;
    }
  };

  if (bytes.length <= NODE_LINK_LIMITS.chunkBytes) {
    await invokeFenced({
      operation: 'file.write-files',
      input: {
        root,
        relPath: '.',
        files: [{ path: normalizedRel, content: bytes.toString('base64') }],
      },
    });
    return { lastCommandId, mutatedAny };
  }

  const parentDir = path.posix.dirname(normalizedRel);
  if (parentDir && parentDir !== '.') {
    await invokeFenced({
      operation: 'file.mkdir',
      input: { root, relPath: parentDir },
    });
  }
  for (let offset = 0; offset < bytes.length; offset += NODE_LINK_LIMITS.chunkBytes) {
    const slice = bytes.subarray(
      offset,
      Math.min(offset + NODE_LINK_LIMITS.chunkBytes, bytes.length),
    );
    await invokeFenced({
      operation: 'file.write-range',
      input: {
        root,
        relPath: normalizedRel,
        offset,
        content: slice.toString('base64'),
        truncate: offset === 0,
      },
    });
  }
  return { lastCommandId, mutatedAny };
}
