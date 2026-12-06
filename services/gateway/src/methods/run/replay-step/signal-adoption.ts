import {
  PipelineSteps as PS,
  primaryRoleForFlow,
  resolveRunSlotId,
  type Run,
  type WorkerSignal,
} from '@farmslot/protocol';

import { readSlotFileText } from '../../../host-services/replay-slot-ops.js';
import { updateRunStep } from '../../../runs/store.js';
import { resolveContextFilePath } from '../../../tasks/watcher.js';
import { normalizeWorkerSignal, parseStrictIsoMs } from '../../../tasks/worker-signals.js';
import { retainedDispatchSignal } from '../retained-dispatch-signal.js';

export function canAdoptTaskSignalAfterUncertainDispatch(
  run: Pick<Run, 'steps'>,
  signal: unknown,
): signal is WorkerSignal {
  const dispatch = run.steps.find((step) => step.name === PS.DISPATCH);
  if (dispatch?.status !== 'failed') return false;
  // Structured evidence only: the run engine stamps `promptDeliveryUncertain`
  // when the runner layer throws PromptDeliveryUncertainError. A run failed
  // before that marker existed is simply not adoptable and takes the ordinary
  // fresh-dispatch replay path.
  if (dispatch.outputs?.promptDeliveryUncertain !== true) return false;

  const normalized = normalizeWorkerSignal(signal);
  if (!normalized.ok || !normalized.signal.attemptId) return false;
  const signalAt = parseStrictIsoMs(normalized.signal.timestamp);
  const dispatchStartedAt = parseStrictIsoMs(dispatch.startedAt);
  return signalAt !== null && dispatchStartedAt !== null && signalAt >= dispatchStartedAt;
}

/**
 * The adoption probe could not reach the slot, so replay cannot tell whether a
 * worker is already executing the prompt this replay would resend.
 */
export class ReplayTaskSignalProbeError extends Error {
  override name = 'ReplayTaskSignalProbeError';
}

export async function readAdoptableTaskSignal(
  run: Run,
  opts: { freshDispatch: boolean },
): Promise<WorkerSignal | null> {
  const slotId = resolveRunSlotId(run);
  const context =
    run.agentContexts?.find((candidate) => candidate.role === primaryRoleForFlow(run.flowType)) ??
    run.agentContexts?.[0];
  if (!slotId || !context?.signalFile) return null;
  // An explicit fresh dispatch is the operator abandoning the old worker: a
  // readable signal must not be adopted either, or the request is silently
  // ignored and the run resumes the session it was told to leave behind.
  if (opts.freshDispatch) return null;

  try {
    const { loadSlotVars } = await import('../../../core/config.js');
    const vars = await loadSlotVars(slotId);
    const signalPath = resolveContextFilePath(
      vars.remoteRepo,
      context.signalFile,
      `${vars.remoteRepo}/${context.signalFile}`,
    );
    const result = await readSlotFileText(vars, signalPath);
    // Absent file or unreadable path: `cat` exits non-zero, which is the
    // expected "worker never wrote a signal" case, not an error.
    if (result.exitCode !== 0 || !result.stdout.trim())
      return await retainedDispatchSignal(run, context, vars, undefined);
    let signal: unknown;
    try {
      signal = JSON.parse(result.stdout);
    } catch (error) {
      // A partially written signal file is expected while a worker is mid-write.
      console.warn(
        `[run] replay signal probe for ${run.id.slice(0, 8)} read malformed JSON from ${slotId}: ${(error as Error).message}`,
      );
      return await retainedDispatchSignal(run, context, vars, undefined);
    }
    if (!canAdoptTaskSignalAfterUncertainDispatch(run, signal))
      return await retainedDispatchSignal(run, context, vars, signal);
    return normalizeWorkerSignal(signal).ok ? (signal as WorkerSignal) : null;
  } catch (error) {
    const message = (error as Error).message;
    // Fail closed. The dispatch it would replay had uncertain delivery, so a
    // worker may be executing the prompt right now. Redispatching on a guess
    // would send it a second time.
    throw new ReplayTaskSignalProbeError(
      `Run ${run.id.slice(0, 8)} could not be replayed: the worker signal on slot ${slotId} ` +
        `and its original session could not be confirmed (${message}); no replacement was authorized. ` +
        'Retry after restoring slot reachability and the original session/signal, or explicitly ' +
        'replay from find-slot to select a fresh worker.',
    );
  }
}

export function recordAdoptedDispatchStep(
  runId: string,
  existing: Run,
  adoptedTaskSignal: WorkerSignal,
): void {
  const dispatchStep = existing.steps.find((candidate) => candidate.name === PS.DISPATCH);
  updateRunStep(runId, PS.DISPATCH, {
    status: 'done',
    completedAt: new Date().toISOString(),
    detail: 'Recovered dispatch from its task-local worker signal',
    outputs: {
      ...(dispatchStep?.outputs ?? {}),
      // Answered: a restart skips a run still marked, so the mark must not outlive this.
      promptDeliveryUncertain: false,
      acknowledgement: 'task-signal',
      signalAttemptId: adoptedTaskSignal.attemptId,
      recoveredAt: new Date().toISOString(),
    },
  });
}
