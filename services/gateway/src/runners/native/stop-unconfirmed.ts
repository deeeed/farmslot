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
): Promise<ExpectedNativeStopIntent | null> {
  const run = getRun(runId);
  if (!run) return null;
  const selected = run.agentContexts?.find((item) => item.id === context.id);
  const resolved = resolveNativeContext(run, selected);
  const current = resolved?.owner ?? selected;
  const binding = current?.nativeSession ?? context.nativeSession;
  if (!current || !binding) return null;
  const stopUnconfirmedAt = binding.stopUnconfirmedAt ?? new Date().toISOString();
  let persistedIntent: ExpectedNativeStopIntent | null = null;
  await upsertAgentContext(
    runId,
    current.role,
    { id: current.id },
    {
      mirrorIf: (slot) => slot.current_run_id === runId,
      resolvePatch: (latest) => {
        if (
          latest?.nativeSession?.sessionId !== binding.sessionId ||
          latest.nativeSession.leaseId !== binding.leaseId
        ) {
          return null;
        }
        const persistedStopAt = latest.nativeSession.stopUnconfirmedAt ?? stopUnconfirmedAt;
        persistedIntent = {
          sessionId: latest.nativeSession.sessionId,
          leaseId: latest.nativeSession.leaseId,
          generation: latest.nativeSession.generation,
          stopUnconfirmedAt: persistedStopAt,
        };
        return {
          nativeSession: {
            ...latest.nativeSession,
            stopUnconfirmedAt: persistedStopAt,
          },
        };
      },
    },
  );
  if (!persistedIntent) return null;
  const updated = getRun(runId);
  if (updated) {
    await persistRunNow(updated, 'native worker stop intent persisted', true);
  }
  return persistedIntent;
}

export interface ExpectedNativeStopIntent {
  sessionId: string;
  leaseId: string;
  stopUnconfirmedAt: string;
  generation?: string;
}

/**
 * Clear the persisted `stopUnconfirmedAt` marker after BOTH host cancellation AND any
 * required round settlement have succeeded. When `expectedIntent` is supplied, the update
 * is strictly conditional on the exact lease, generation, and stop marker so a racing
 * caller cannot clear or fail a newly resumed reviewer generation.
 */
export async function clearNativeWorkerStopUnconfirmed(
  runId: string,
  context: Pick<AgentContext, 'id' | 'role' | 'nativeSession'>,
  options: {
    expectedIntent?: ExpectedNativeStopIntent;
    markFailedIfNonTerminal?: boolean;
  } = {},
): Promise<boolean> {
  const run = getRun(runId);
  if (!run) return false;
  const selected = run.agentContexts?.find((item) => item.id === context.id);
  const resolved = resolveNativeContext(run, selected);
  const current = resolved?.owner ?? selected;
  const expectedSessionId = options.expectedIntent?.sessionId ?? context.nativeSession?.sessionId;
  const expectedLeaseId = options.expectedIntent?.leaseId ?? context.nativeSession?.leaseId;
  const expectedStopAt =
    options.expectedIntent?.stopUnconfirmedAt ?? context.nativeSession?.stopUnconfirmedAt;
  const checkGeneration =
    options.expectedIntent !== undefined && 'generation' in options.expectedIntent;
  const expectedGeneration = options.expectedIntent?.generation;
  if (!current || !expectedSessionId || !expectedLeaseId || !expectedStopAt) return false;
  let cleared = false;
  await upsertAgentContext(
    runId,
    current.role,
    { id: current.id },
    {
      mirrorIf: (slot) => slot.current_run_id === runId,
      resolvePatch: (latest) => {
        if (
          latest?.nativeSession?.sessionId !== expectedSessionId ||
          latest.nativeSession.leaseId !== expectedLeaseId ||
          latest.nativeSession.stopUnconfirmedAt !== expectedStopAt ||
          (checkGeneration && latest.nativeSession.generation !== expectedGeneration)
        ) {
          return null;
        }
        cleared = true;
        const nextSession = { ...latest.nativeSession };
        delete nextSession.stopUnconfirmedAt;
        const shouldMarkFailed =
          options.markFailedIfNonTerminal === true &&
          latest.status !== 'complete' &&
          latest.status !== 'failed' &&
          latest.status !== 'blocked';
        return {
          ...(shouldMarkFailed ? { status: 'failed' as const } : {}),
          nativeSession: nextSession,
        };
      },
    },
  );
  if (!cleared) return false;
  const updated = getRun(runId);
  if (updated) {
    await persistRunNow(updated, 'native worker stop confirmed', true);
  }
  return true;
}
