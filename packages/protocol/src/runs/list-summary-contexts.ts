// runs/list-summary-contexts.ts — agent contexts on a `run.list` summary row.
import type { NativeWorkerSessionBinding } from '../contracts/agents.js';
import type { Run } from '../contracts/runs.js';

import type { RunListAgentContext } from './list-row.js';

/**
 * What lists read of an agent context. Host paths, prompts and delivery records stay out, and so
 * does a field added later until a list needs it.
 */
const SUMMARY_CONTEXT_KEYS = [
  'id',
  'label',
  'role',
  'status',
  'error',
  'slotId',
  'runId',
  'taskFile',
  'artifactScope',
  'reviewId',
  'reviewLoopNumber',
  'reviewFallback',
  'reviewResultValidatedAt',
  'runner',
  'model',
  'effort',
  'reasoningReceipt',
  'target',
  'nativeSessionOwner',
  'runnerSessionId',
  'nudgeCount',
  'startedAt',
  'attemptStartedAt',
  'promptDeliveryStartedAt',
  'signalAttemptId',
  'lastSignalAt',
  'updatedAt',
  'completedAt',
] as const satisfies ReadonlyArray<keyof RunListAgentContext>;

/** The binding without its host directory and the instruction a recovery is sent. */
function summaryBinding({
  stateDirectory: _stateDirectory,
  recovery,
  ...binding
}: NativeWorkerSessionBinding): NativeWorkerSessionBinding {
  if (!recovery) return binding;
  const { text: _text, ...kept } = recovery;
  return { ...binding, recovery: kept };
}

type SummaryAgentContext = Pick<
  RunListAgentContext,
  (typeof SUMMARY_CONTEXT_KEYS)[number] | 'nativeSession' | 'nativeSessionHistory'
>;

export function summaryAgentContexts(
  agentContexts: Run['agentContexts'],
): RunListAgentContext[] | undefined {
  return agentContexts?.map((context) => {
    const row: SummaryAgentContext = {
      id: context.id,
      label: context.label,
      role: context.role,
      status: context.status,
      slotId: context.slotId,
      runId: context.runId,
    };
    for (const key of SUMMARY_CONTEXT_KEYS)
      if (context[key] !== undefined) Object.assign(row, { [key]: context[key] });
    const { nativeSession, nativeSessionHistory } = context;
    if (nativeSession) row.nativeSession = summaryBinding(nativeSession);
    if (nativeSessionHistory) row.nativeSessionHistory = nativeSessionHistory.map(summaryBinding);
    return row;
  });
}
