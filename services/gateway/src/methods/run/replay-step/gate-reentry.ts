import {
  Events,
  PipelineSteps as PS,
  type Run,
  type RunDecision,
  type RunStatus,
} from '@farmslot/protocol';

import { pendingDecisionForRun } from '../../../run-engine/decision-projection.js';
import { resolveEngineDecision } from '../../../run-engine/engine-decisions.js';
import {
  reopenSupersededGateDecisions,
  supersedeStaleHumanGateDecisions,
} from '../../../run-engine/gate-policy.js';
import { getRun, persistRunNow, updateRun, updateRunStep } from '../../../runs/store.js';

import type { Emit, GateReentry } from './types.js';

/**
 * Gate decisions superseded by replays of a run that are still in flight. The last of
 * those replays to finish reopens them when none revived the run, so overlapping
 * replays cannot strand them (TAT-4158 4237202e, 2026-10-20).
 */
const gateReentries = new Map<string, GateReentry>();

export interface SupersedeGateDecisionsInput {
  runId: string;
  existing: Run;
  replayStepName: string;
  replaysTaskGeneration: boolean;
  replaysThroughGate: boolean;
  ownedGeneration: number;
  cancelledEngine: boolean;
}

/**
 * Supersede pending human-gate decisions synchronously right after the generation bump,
 * before any awaited work, so a stale decision resolving during slot/artifact awaits
 * cannot start a competing engine loop at this replay's generation.
 */
export function supersedeGateDecisionsForReplay(input: SupersedeGateDecisionsInput): {
  supersededGateAudit: RunDecision[];
  gateReentry: GateReentry;
} {
  const {
    runId,
    existing,
    replayStepName,
    replaysTaskGeneration,
    replaysThroughGate,
    ownedGeneration,
    cancelledEngine,
  } = input;
  const supersededGateAudit =
    replaysTaskGeneration || replaysThroughGate
      ? existing.decisions.filter(
          (d) =>
            (d.type === 'engine_human_gate' || d.type === 'engine_review_posting') && !d.resolvedAt,
        )
      : [];
  if (supersedeStaleHumanGateDecisions(supersededGateAudit) > 0) {
    updateRun(runId, { decisions: existing.decisions });
  }
  if (replayStepName === PS.HUMAN_GATE)
    updateRunStep(runId, PS.HUMAN_GATE, {
      detail: 'Preparing operator decision: replaying gate',
    });
  const gateReentry: GateReentry = gateReentries.get(runId) ?? {
    decisionIds: new Set(),
    inFlight: 0,
    revived: false,
  };
  for (const decision of supersededGateAudit) gateReentry.decisionIds.add(decision.id);
  gateReentry.inFlight += 1;
  gateReentry.generation = ownedGeneration;
  gateReentry.cancelledEngine ||= cancelledEngine;
  gateReentries.set(runId, gateReentry);
  return { supersededGateAudit, gateReentry };
}

export interface LeaveGateReentryContext {
  runId: string;
  entryStatus: RunStatus;
  replayStepName: string;
  emit: Emit;
  startReplayEngine: (expectedGeneration?: number) => Promise<void> | undefined;
}

/**
 * A replay that fails before any replay revives the run leaves the run as it found
 * it, so the gate decisions superseded meanwhile open again. Otherwise a blocked run
 * is left with nothing to resolve. A status change since means another action owns
 * the run; then they stay superseded.
 */
async function reopenGateDecisions(
  ctx: LeaveGateReentryContext,
  decisionIds: Set<string>,
  error: unknown,
): Promise<boolean> {
  const current = getRun(ctx.runId);
  if (!current || current.status !== ctx.entryStatus) return false;
  const { decisions, reopened } = reopenSupersededGateDecisions(current.decisions, decisionIds);
  if (!reopened.length) return false;
  // Their engine loop was cancelled at a generation the replay since bumped: woken, it
  // returns 'abort'. Retiring it routes the reopened card through the lost-engine
  // continuation instead of a waiter that would swallow the person's choice.
  for (const decision of reopened) resolveEngineDecision(decision.id, 'superseded');
  const run = updateRun(ctx.runId, { decisions });
  if (run.steps.some((step) => step.name === PS.HUMAN_GATE && step.status === 'running'))
    updateRunStep(ctx.runId, PS.HUMAN_GATE, { detail: 'Waiting for operator decision' });
  await persistRunNow(run, 'replay-rollback-decisions');
  ctx.emit(Events.RUN_UPDATED, { run });
  for (const decision of reopened)
    ctx.emit(Events.RUN_DECISION_NEW, {
      runId: run.id,
      decision: pendingDecisionForRun(run, decision),
      slotId: run.slotId,
    });
  console.log(
    `[run] replay of ${ctx.runId.slice(0, 8)} failed (${error instanceof Error ? error.message : String(error)}); reopened ${reopened.length} superseded gate decision(s)`,
  );
  return true;
}

/**
 * A replay that cancelled the gate's live engine gives it back, and that engine presents its
 * own card. Reopening the superseded card instead leaves it with no engine, and a gate action
 * resumes the run only while it reads blocked or human-gating (ba397e2c read monitoring while
 * its worker worked). Runs no engine was driving (a recovery holding the gate), and runs with
 * any other open decision, get their cards reopened for their owner instead.
 */
async function resumeGateEngine(
  ctx: LeaveGateReentryContext,
  entry: GateReentry,
  error: unknown,
): Promise<boolean> {
  const current = getRun(ctx.runId);
  if (
    ctx.replayStepName !== PS.HUMAN_GATE ||
    !entry.cancelledEngine ||
    !current ||
    current.status !== ctx.entryStatus ||
    current.engineState?.generation !== entry.generation ||
    current.decisions.some((decision) => !decision.resolvedAt) ||
    !current.steps.some((step) => step.name === PS.HUMAN_GATE && step.status === 'running')
  )
    return false;
  console.warn(
    `[run] replay of ${ctx.runId.slice(0, 8)} from ${ctx.replayStepName} failed (${error instanceof Error ? error.message : String(error)}); resuming its gate`,
  );
  // The cancelled loop's waiters on the superseded cards return 'abort'.
  for (const decisionId of entry.decisionIds) resolveEngineDecision(decisionId, 'superseded');
  // The engine finalizes a blocked run as terminal on entry; the gate it resumes is waiting.
  try {
    if (current.status !== 'human-gating')
      await persistRunNow(updateRun(ctx.runId, { status: 'human-gating' }), 'replay-resume-gate');
  } finally {
    // Only this replay's generation: a replay that took the run meanwhile owns its gate.
    if (getRun(ctx.runId)?.engineState?.generation === entry.generation)
      void ctx.startReplayEngine(entry.generation);
  }
  return true;
}

export async function releaseGateReentry(
  ctx: LeaveGateReentryContext,
  entry: GateReentry | undefined,
  failed: boolean,
  error?: unknown,
): Promise<void> {
  if (!entry) return;
  entry.inFlight -= 1;
  if (entry.inFlight > 0) return;
  gateReentries.delete(ctx.runId);
  if (!failed || entry.revived) return;
  if (!(await resumeGateEngine(ctx, entry, error)))
    await reopenGateDecisions(ctx, entry.decisionIds, error);
}
