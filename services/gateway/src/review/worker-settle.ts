// worker-settle.ts — Lets a finishing worker end its last turn before review files are staged.

import { type AgentContext, isReviewerAgentRole, type Run } from '@farmslot/protocol';

import { selectAgentContext } from '../agents/contexts.js';
import {
  type OwnedWorkerIdleWaitBounds,
  waitForOwnedWorkerIdle,
} from '../run-engine/owned-worker-idle-wait.js';
import { readAgentContextProgress, type RunProgressObservation } from '../runners/run-progress.js';
import { getRun } from '../runs/store.js';

// A worker signals completion inside its last turn, which then ends in seconds to a few minutes.
const WORKER_SETTLE_WAIT: OwnedWorkerIdleWaitBounds = {
  pollMs: 2_000,
  maxPollMs: 10_000,
  timeoutMs: 3 * 60_000,
};

type ContextProgressReader = (
  run: Run,
  context: AgentContext | undefined,
) => Promise<RunProgressObservation>;

/** The worker's and its latest fix turn's progress. A reviewer never reads as the worker. */
async function readWorkerProgress(
  run: Run,
  read: ContextProgressReader,
): Promise<RunProgressObservation> {
  const primary = selectAgentContext(run, { role: 'primary' }) ?? undefined;
  const fix = run.agentContexts?.filter((context) => context.role === 'review-fix').at(-1);
  // The primary role of a review-only flow is the reviewer itself.
  const owners = primary && isReviewerAgentRole(primary.role) ? [] : [primary];
  if (fix) owners.push(fix);
  const observed = await Promise.all(owners.map((context) => read(run, context)));
  return observed.find(({ kind }) => kind === 'making-progress') ?? { kind: 'idle' };
}

/**
 * Waits, bounded, for the run's worker to end the turn it signalled completion from. The session
 * is never stopped: a send-back or fix pass resumes it. Only a proven active turn waits; a worker
 * still busy at the bound is reported and the review goes on, as its transfers stage outside the
 * checkout's visible files.
 */
export async function settleWorkerBeforeReview(
  runId: string,
  options: { read?: ContextProgressReader; bounds?: OwnedWorkerIdleWaitBounds } = {},
): Promise<void> {
  const run = getRun(runId);
  if (!run) return;
  // The stored run is mutable: a replay during the first read must not lend its generation.
  const generation = run.engineState?.generation ?? 0;
  const read = options.read ?? readAgentContextProgress;
  const readProgress = (current: Run) => readWorkerProgress(current, read);
  if ((await readProgress(run)).kind !== 'making-progress') return;
  const waited = await waitForOwnedWorkerIdle(runId, generation, {
    readProgress,
    bounds: options.bounds ?? WORKER_SETTLE_WAIT,
  });
  if (waited === 'timeout')
    console.warn(
      `[review] run ${runId.slice(0, 8)} — worker turn still active after the settle wait; starting the review beside it`,
    );
}
