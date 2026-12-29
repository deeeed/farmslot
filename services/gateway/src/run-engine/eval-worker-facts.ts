// eval-worker-facts.ts — Freezes an eval worker's first output before its judge.
import { setTimeout as delay } from 'node:timers/promises';

import { PipelineSteps, type Run } from '@farmslot/protocol';

import { evalWorkerBlockedReason } from '../evals/blocked-first-output.js';
import {
  freezeEvalFirstOutputPackage,
  readFrozenEvalFirstOutputPackage,
} from '../evals/package-store.js';
import { recheckReviewCheckout } from '../evals/review-checkout.js';
import { extractAndPersistSessionCost } from '../run-completion/orchestrator.js';
import { captureRunOutput } from '../run-completion/output.js';
import { readRunProgress } from '../runners/run-progress.js';
import { getRun, updateRunStep } from '../runs/store.js';

import { runSupersededSince } from './run-generation.js';

/** Test seams for the capture of an eval worker's first output. */
export interface EvalWorkerFactsContext {
  readEvalWorkerProgress?: typeof readRunProgress;
  extractEvalWorkerCost?: typeof extractAndPersistSessionCost;
  captureEvalWorkerOutput?: typeof captureRunOutput;
  waitForEvalWorkerProgress?: () => Promise<void>;
  /** How long, and how often, to read again an eval worker whose state could not be read. */
  evalWorkerReconnect?: { timeoutMs: number; pollMs: number };
}

// A node reconnects within seconds of a gateway restart; until then its worker reads as unproven.
const EVAL_WORKER_RECONNECT = { timeoutMs: 60_000, pollMs: 2_000 };

async function waitForEvalWorkerIdle(
  run: Run,
  generation: number,
  context: EvalWorkerFactsContext,
): Promise<void> {
  const { timeoutMs, pollMs } = context.evalWorkerReconnect ?? EVAL_WORKER_RECONNECT;
  // From the first unproven answer: that read alone may have spent its whole RPC timeout.
  let deadline: number | undefined;
  const owned = () => {
    const current = getRun(run.id);
    if (runSupersededSince(current, generation))
      throw new Error('Eval worker capture was superseded');
    return current!;
  };
  for (;;) {
    const current = owned();
    const progress = await (context.readEvalWorkerProgress ?? readRunProgress)(current);
    // An operator may have replayed or cancelled the run during that remote read.
    owned();
    if (progress.kind === 'idle') return;
    if (progress.kind === 'unproven' && Date.now() < (deadline ??= Date.now() + timeoutMs)) {
      updateRunStep(run.id, PipelineSteps.REVIEW, {
        detail: 'Waiting for the worker node to reconnect',
      });
      await delay(Math.min(pollMs, Math.max(0, deadline - Date.now())));
      continue;
    }
    if (progress.kind !== 'making-progress')
      throw new Error(
        `Eval worker idle is unconfirmed (${progress.kind})${progress.reason ? `: ${progress.reason}` : ''}`,
      );
    deadline = undefined;
    updateRunStep(run.id, PipelineSteps.REVIEW, {
      detail: 'Waiting for the first worker turn to finish',
    });
    await (context.waitForEvalWorkerProgress?.() ?? delay(250));
  }
}

/** Freeze an eval worker's first output and usage once its turn has ended, before the judge reads it. */
export async function freezeEvalWorkerFacts(
  run: Run,
  context: EvalWorkerFactsContext,
): Promise<void> {
  if (await readFrozenEvalFirstOutputPackage(run)) return;
  const generation = run.engineState?.generation ?? 0;
  await waitForEvalWorkerIdle(run, generation, context);
  await recheckReviewCheckout(run.id);
  await (context.captureEvalWorkerOutput ?? captureRunOutput)(run.id, true, true);
  const cost = await (context.extractEvalWorkerCost ?? extractAndPersistSessionCost)(run.id);
  const current = getRun(run.id);
  if (runSupersededSince(current, generation))
    throw new Error('Eval worker capture was superseded');
  const first = current?.engineState?.evalExperiment?.blind?.firstOutput;
  const started = Date.parse(
    current?.steps.find(({ name }) => name === PipelineSteps.DISPATCH)?.startedAt ?? '',
  );
  const ended = Date.parse(first?.capturedAt ?? '');
  const blockedReason = evalWorkerBlockedReason(current!);
  await freezeEvalFirstOutputPackage(
    current!,
    {
      durationMs:
        Number.isFinite(started) && Number.isFinite(ended) && ended >= started
          ? ended - started
          : undefined,
      costEstimate: cost.costUsd ?? undefined,
      sessionTurns: cost.turns ?? undefined,
      sessionInputTokens: cost.inputTokens ?? undefined,
      sessionOutputTokens: cost.outputTokens ?? undefined,
      sessionTotalTokens: cost.totalTokens ?? undefined,
    },
    blockedReason ? [`Worker blocked: ${blockedReason}`] : [],
  );
}
