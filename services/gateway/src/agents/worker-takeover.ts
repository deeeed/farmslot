import type { AgentContext, FlowType, Run } from '@farmslot/protocol';

import { getRun, persistRunNow, updateRunAgentContexts } from '../runs/store.js';

/** The runs whose launch may have started this run's tmux worker: its own, and those it took over. */
export function workerLaunchRunIds(run: Pick<Run, 'id' | 'agentContexts'>): Set<string> {
  const takenOver = (run.agentContexts ?? []).flatMap((c) => c.workerLaunchRunIds ?? []);
  return new Set([...takenOver, run.id]);
}

/** What a run takes over with the live tmux worker of `priorRun`. */
export function takeOverWorker(
  priorRun: Pick<Run, 'id' | 'agentContexts'> | null | undefined,
  prior: Pick<AgentContext, 'nudgeCount'> | null | undefined,
) {
  return {
    nudgeCount: (prior?.nudgeCount ?? 0) + 1,
    launchedBy: priorRun ? [...workerLaunchRunIds(priorRun)] : [],
  };
}

/** The slot row of a live worker that now works on `run`'s task. */
export function takenOverSlotFields(
  run: Pick<Run, 'id' | 'familyId' | 'lane' | 'variant'>,
  task: { ticketOrPr: string; flowType: FlowType; id: string; dir: string },
) {
  return {
    lifecycle: 'busy',
    phase: 'working',
    agent: 'working',
    handoff_run_id: null,
    current_run_id: run.id,
    current_ticket_or_pr: task.ticketOrPr,
    current_flow_type: task.flowType,
    current_family_id: run.familyId ?? null,
    current_lane: run.lane ?? null,
    current_variant: run.variant ?? null,
    task_id: task.id,
    task_file: `${task.dir}/TASK.md`,
    dispatched_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
}

/**
 * Claim the slot of a live worker that accepted the run's task. Recovery takes the claim alone as
 * proof of the handoff, so who launched the worker is on disk before it. A refused claim takes
 * that back; one that fails keeps it, since the slot may already name the run.
 */
export async function claimTakenOverWorker<Claim extends { claimed: boolean }>(
  runId: string,
  launchedBy: string[],
  claim: () => Promise<Claim>,
): Promise<Claim> {
  if (launchedBy.length === 0) return claim();
  const before = getRun(runId)?.agentContexts?.[0]?.workerLaunchRunIds;
  const run = updateRunAgentContexts(runId, (_run, [worker, ...others]) => {
    if (!worker) throw new Error(`Run ${runId} has no agent context to record its worker on`);
    const ids = [...new Set([...(before ?? []), ...launchedBy])];
    return [{ ...worker, workerLaunchRunIds: ids }, ...others];
  });
  const recordedOn = run.agentContexts?.[0]?.id;
  await persistRunNow(run, 'worker takeover');
  const result = await claim();
  if (!result.claimed)
    updateRunAgentContexts(runId, (_run, contexts) =>
      contexts.map((context) =>
        context.id === recordedOn ? { ...context, workerLaunchRunIds: before } : context,
      ),
    );
  return result;
}
