import type { AgentContext } from '@farmslot/protocol';

import { upsertAgentContext } from '../../agents/contexts.js';
import { resolveNativeContext } from '../../agents/native-context.js';
import { getRun, persistRunNow } from '../../runs/store.js';

/**
 * Durably record that cancellation has been initiated for a native worker lease BEFORE
 * sending the host cancel RPC. If the gateway crashes before cancellation and settlement
 * complete, startup and replay see this marker and must reconcile the lease first.
 */
export async function markNativeWorkerStopUnconfirmed(
  runId: string,
  context: Pick<AgentContext, 'id' | 'role' | 'nativeSession'>,
): Promise<void> {
  const run = getRun(runId);
  if (!run) return;
  const selected = run.agentContexts?.find((item) => item.id === context.id);
  const resolved = resolveNativeContext(run, selected);
  const current = resolved?.owner ?? selected;
  const binding = current?.nativeSession ?? context.nativeSession;
  if (!current || !binding) return;
  const stopUnconfirmedAt = binding.stopUnconfirmedAt ?? new Date().toISOString();
  await upsertAgentContext(
    runId,
    current.role,
    { id: current.id },
    {
      mirrorIf: (slot) => slot.current_run_id === runId,
      resolvePatch: (latest) =>
        latest?.nativeSession?.sessionId === binding.sessionId &&
        latest.nativeSession.leaseId === binding.leaseId
          ? {
              nativeSession: {
                ...latest.nativeSession,
                stopUnconfirmedAt: latest.nativeSession.stopUnconfirmedAt ?? stopUnconfirmedAt,
              },
            }
          : null,
    },
  );
  const updated = getRun(runId);
  if (updated) {
    await persistRunNow(updated, 'native worker stop intent persisted', true);
  }
}

/**
 * Clear the persisted `stopUnconfirmedAt` marker after BOTH host cancellation AND any
 * required round settlement have succeeded.
 */
export async function clearNativeWorkerStopUnconfirmed(
  runId: string,
  context: Pick<AgentContext, 'id' | 'role' | 'nativeSession'>,
): Promise<void> {
  const run = getRun(runId);
  if (!run) return;
  const selected = run.agentContexts?.find((item) => item.id === context.id);
  const resolved = resolveNativeContext(run, selected);
  const current = resolved?.owner ?? selected;
  const binding = current?.nativeSession;
  if (!current || !binding?.stopUnconfirmedAt) return;
  await upsertAgentContext(
    runId,
    current.role,
    { id: current.id },
    {
      mirrorIf: (slot) => slot.current_run_id === runId,
      resolvePatch: (latest) => {
        if (
          latest?.nativeSession?.sessionId !== binding.sessionId ||
          latest.nativeSession.leaseId !== binding.leaseId ||
          !latest.nativeSession.stopUnconfirmedAt
        ) {
          return null;
        }
        const nextSession = { ...latest.nativeSession };
        delete nextSession.stopUnconfirmedAt;
        return { nativeSession: nextSession };
      },
    },
  );
  const updated = getRun(runId);
  if (updated) {
    await persistRunNow(updated, 'native worker stop confirmed', true);
  }
}
