// PR number rehydration (with safe slot reclaim + ci-watch replay) and worker signal probe.
import {
  completesWithoutPublication,
  parseGitHubRef,
  PipelineSteps,
  pipelineStepsForRun,
  primaryRoleForFlow,
  type Run,
  type RunProbeWorkerSignalParams,
  type RunProbeWorkerSignalResult,
  type RunRehydratePrNumberParams,
  type RunRehydratePrNumberResult,
} from '@farmslot/protocol';

import { selectAgentContext } from '../../agents/contexts.js';
import {
  isPublishedStatus,
  publicationStatusForRun,
  requiresPublicationApproval,
} from '../../run-completion/orchestrator.js';
import { probeWorkerSignalForRun } from '../../run-engine/run-monitor.js';
import { getRun } from '../../runs/store.js';
import { resolvePrRef } from '../dispatch/ticket-ref.js';

import type { RunEmit } from './create-types.js';
import { loadProjectCiRepo } from './interactive-dev.js';
import { blockedRunResumableSignal, runReplayStep } from './replay-step.js';

function validateRehydrateEligibility(
  run: Run,
  params: RunRehydratePrNumberParams,
): RunRehydratePrNumberResult | null {
  if (completesWithoutPublication(run)) {
    return { ok: false, reason: `${run.completionPolicy} runs never link or rehydrate PR numbers` };
  }
  if (requiresPublicationApproval(run) && !isPublishedStatus(publicationStatusForRun(run))) {
    return {
      ok: false,
      reason: `publication status is ${publicationStatusForRun(run)}; human-approved publication is required before PR rehydrate`,
    };
  }
  if (run.prNumber && !params.prRef) {
    return { ok: false, reason: `already linked to PR #${run.prNumber}` };
  }
  return null;
}

async function resolveRehydratePrNumber(
  run: Run,
  params: RunRehydratePrNumberParams,
  ciRepo: string,
): Promise<{ prNumber: number } | RunRehydratePrNumberResult> {
  const { findPRNumber } = await import('../../integrations/pr-linkage.js');
  let prNumber: number | null;
  if (params.prRef) {
    const resolved = await resolvePrRef(params.prRef, ciRepo);
    const parsed = parseGitHubRef(resolved);
    if (!parsed || !Number.isFinite(parsed.number)) {
      return { ok: false, reason: `invalid PR ref: ${params.prRef}` };
    }
    prNumber = parsed.number;
  } else {
    prNumber = await findPRNumber(run, ciRepo);
  }
  if (!prNumber) return { ok: false, reason: 'still no PR on branch' };
  return { prNumber };
}

/**
 * Reclaim: restore full slot identity so S.CI_WATCH's markSlotHeld writes a
 * coherent record AND any chained follow-up dispatch (pr-complete, update-branch)
 * passes evaluateSlotIdentityPolicy. Completion's resetSlot clears
 * family_id/lane/variant alongside current_run_id, so replaying without them
 * would break same-family reuse checks.
 */
async function reclaimSlotForCiWatch(run: Run & { slotId: string }, runId: string): Promise<void> {
  const { claimSlotStatusIf } = await import('../../core/index.js');
  const {
    SLOT_CLAIM_REFUSED_CODE,
    slotClaimBlockedByHandoff,
    slotClaimBlockedByLiveOwner,
    slotClaimBlockedByRelease,
  } = await import('../dispatch/slot-scoring.js');
  const reclaim = await claimSlotStatusIf(
    run.slotId,
    // Exclusivity decided INSIDE the CAS — the fleet snapshot consulted
    // above can be stale by the time this write runs.
    (slot) =>
      slotClaimBlockedByRelease(slot) === null &&
      slotClaimBlockedByHandoff(slot, runId) === null &&
      slotClaimBlockedByLiveOwner(slot, runId, getRun) === null,
    {
      current_run_id: runId,
      current_flow_type: run.flowType || null,
      current_ticket_or_pr: run.ticketOrPr,
      current_family_id: run.familyId ?? null,
      current_lane: run.lane ?? null,
      current_variant: run.variant ?? null,
    },
  );
  if (!reclaim.claimed) {
    throw Object.assign(
      new Error(`Slot ${run.slotId} is mid-release; ci-watch replay cannot reclaim it`),
      { code: SLOT_CLAIM_REFUSED_CODE },
    );
  }
}

/**
 * Replay CI_WATCH when the slot is either still ours OR free. Completion calls
 * resetSlot() which clears current_run_id even when keepWork=true, so the common
 * post-completion state is "slot free, no owner" — we must reclaim it before
 * replay. Skip replay only when another run has taken the slot or it is busy.
 */
async function reclaimAndReplayCiWatch(
  run: Run,
  params: RunRehydratePrNumberParams,
  prNumber: number,
  emit: RunEmit,
): Promise<RunRehydratePrNumberResult> {
  if (!run.slotId) {
    return {
      ok: true,
      prNumber,
      run: getRun(params.runId)!,
      reason: 'linked; no slotId to replay ci-watch',
    };
  }
  // Force-refresh: cachedFleet can lag the just-written .farm-status.json
  // when the operator clicks rescue seconds after completion.
  const { loadFleetStatus } = await import('../../fleet/state.js');
  const fleet = await loadFleetStatus(true);
  const slotStatus = fleet.slots.find((s) => s.slot === run.slotId);
  if (!slotStatus) {
    return {
      ok: true,
      prNumber,
      run: getRun(params.runId)!,
      reason: `linked; slot ${run.slotId} not found in fleet, skipping ci-watch replay`,
    };
  }
  // Reclaim allowlist: only replay ci-watch when the slot is in a state we can
  // safely take over (`ready` after completion resetSlot, or `held` by us).
  // Never steal `manual`, `disabled`, `busy`, or another run's slot.
  const ownedByOther = slotStatus.currentRunId && slotStatus.currentRunId !== params.runId;
  const lifecycleReclaimable =
    slotStatus.lifecycle === 'ready' || (slotStatus.lifecycle === 'held' && !ownedByOther);
  if (!lifecycleReclaimable || ownedByOther) {
    return {
      ok: true,
      prNumber,
      run: getRun(params.runId)!,
      reason: `linked; slot ${run.slotId} not reclaimable (lifecycle=${slotStatus.lifecycle}, current_run_id=${slotStatus.currentRunId?.slice(0, 8) ?? '-'}), skipping ci-watch replay`,
    };
  }
  // Skip ci-watch replay for flows that omit that step (e.g. review-pr).
  const flowSteps = pipelineStepsForRun(run) ?? [];
  if (!flowSteps.includes(PipelineSteps.CI_WATCH)) {
    return {
      ok: true,
      prNumber,
      run: getRun(params.runId)!,
      reason: `linked; flow '${run.flowType}' has no ci-watch step, nothing to replay`,
    };
  }
  if (slotStatus.currentRunId !== params.runId) {
    await reclaimSlotForCiWatch(run as Run & { slotId: string }, params.runId);
  }
  try {
    await runReplayStep({ runId: params.runId, stepName: 'ci-watch' }, emit);
  } catch (err) {
    console.warn(
      `[run] rehydrate prNumber succeeded but ci-watch replay failed: ${(err as Error).message}`,
    );
    return {
      ok: true,
      prNumber,
      run: getRun(params.runId)!,
      reason: `linked; ci-watch replay failed: ${(err as Error).message}`,
    };
  }
  return { ok: true, prNumber, run: getRun(params.runId)! };
}

export async function runRehydratePrNumber(
  params: RunRehydratePrNumberParams,
  emit: RunEmit,
): Promise<RunRehydratePrNumberResult> {
  const run = getRun(params.runId);
  if (!run) throw new Error(`Run not found: ${params.runId}`);
  const ineligible = validateRehydrateEligibility(run, params);
  if (ineligible) return ineligible;
  const ciRepo = await loadProjectCiRepo(run.project);
  if (!ciRepo) return { ok: false, reason: 'no ci.repo configured' };

  const resolved = await resolveRehydratePrNumber(run, params, ciRepo);
  if ('ok' in resolved) return resolved;
  const { prNumber } = resolved;

  // persistRunPrNumber already broadcasts RUN_UPDATED via the gateway's
  // shared broadcaster; no need to emit again from this handler.
  const { persistRunPrNumber } = await import('../../integrations/pr-linkage.js');
  await persistRunPrNumber(params.runId, prNumber);
  return reclaimAndReplayCiWatch(run, params, prNumber, emit);
}

export async function runProbeWorkerSignal(
  params: RunProbeWorkerSignalParams,
): Promise<RunProbeWorkerSignalResult> {
  const run = getRun(params.runId);
  if (!run) throw new Error(`Run not found: ${params.runId}`);
  if (run.status === 'blocked') {
    const check = await blockedRunResumableSignal(run);
    return { ...check.probe, resumable: check.signal !== null };
  }
  const ctx = selectAgentContext(run, { role: primaryRoleForFlow(run.flowType) });
  return probeWorkerSignalForRun(params.runId, run.slotId, ctx);
}
