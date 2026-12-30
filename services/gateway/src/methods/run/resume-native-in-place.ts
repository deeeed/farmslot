import type { Run, RunResumeParams } from '@farmslot/protocol';

import type { RunResumeAcknowledgement } from '../../run-lifecycle/resume-types.js';
import { getRun } from '../../runs/store.js';

import type { RunResumeTransitionDependencies } from './lifecycle-control.js';

type Emit = (event: string, payload: unknown) => void;

/**
 * Resume a run whose stopped native worker is still its own: one its monitor holds after a host
 * stop, or one blocked on a single retained recovery decision. Null when neither applies.
 */
export async function resumeNativeWorkerInPlace(
  existing: Run,
  params: RunResumeParams,
  emit: Emit,
  deps: Pick<RunResumeTransitionDependencies, 'resumeBlockedDecision'>,
): Promise<RunResumeAcknowledgement | null> {
  if (
    existing.status === 'monitoring' &&
    existing.waitingForOperator?.cause === 'native-host-stopped'
  ) {
    // Its monitor still runs and picks the resumed worker up, so nothing is redriven.
    const { resumeNativeWorker } = await import('../../runners/native/worker-recovery.js');
    await resumeNativeWorker(existing.id, { purpose: 'host-loss' });
    const resumed = getRun(params.runId)!;
    const generation = resumed.engineState?.generation ?? 0;
    return {
      run: resumed,
      previousGeneration: generation,
      generation,
      stepName: 'monitor',
      status: resumed.status,
      acknowledgedAt: new Date().toISOString(),
    };
  }
  const { NATIVE_WORKER_RESUME_ACTION, runRecoveryHints } = await import('@farmslot/protocol');
  const recovery =
    existing.status === 'blocked' && existing.transport === 'native'
      ? existing.decisions.filter(
          (decision) =>
            !decision.resolvedAt &&
            decision.type === 'monitor_interactive_handoff' &&
            decision.actions.some((action) => action.id === NATIVE_WORKER_RESUME_ACTION),
        )
      : [];
  if (recovery.length === 1) {
    const previousGeneration = existing.engineState?.generation ?? 0;
    try {
      if (params.confirmStopped === true) {
        const { confirmNativeWorkerStopped } =
          await import('../../runners/native/worker-control.js');
        await confirmNativeWorkerStopped(existing.id);
      }
      if (deps.resumeBlockedDecision)
        await deps.resumeBlockedDecision(existing.id, recovery[0].id, emit);
      else {
        const { resolveRunDecision } = await import('../run.js');
        await resolveRunDecision(
          {
            runId: existing.id,
            decisionId: recovery[0].id,
            actionId: NATIVE_WORKER_RESUME_ACTION,
          },
          emit,
        );
      }
    } catch (error) {
      throw new Error(
        `${(error as Error).message}. ${runRecoveryHints(getRun(existing.id)!).join(' ')}`,
        { cause: error },
      );
    }
    const current = getRun(existing.id)!;
    const generation = current.engineState?.generation ?? 0;
    return {
      run: current,
      previousGeneration,
      generation,
      stepName: 'monitor',
      status: current.status,
      acknowledgedAt: new Date().toISOString(),
    };
  }
  return null;
}
