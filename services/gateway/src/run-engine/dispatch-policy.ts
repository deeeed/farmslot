import type { DispatchPreviewParams, Run } from '@farmslot/protocol';

import { assertRunnerTransport, normalizeRunner, runnerDefaultModel } from '../runners/registry.js';

export { resolveCIWatchChainFlowType } from './ci-watch-chain-flow.js';

export function interactiveLightweightSkipOutputs(step: string): {
  inputs: Record<string, unknown>;
  outputs: Record<string, unknown>;
} {
  return {
    inputs: { enabled: false, policy: 'interactive-lightweight', step },
    outputs: {
      skipped: true,
      reason: 'interactive-lightweight-policy',
      source: 'operator-policy',
    },
  };
}

export function resolveRunBaseSha(
  run: Partial<Pick<Run, 'startRef' | 'preWorkBaseSha'>>,
): string | undefined {
  return (
    run.startRef?.resolvedSha?.trim() ||
    run.startRef?.requestedRef?.trim() ||
    run.preWorkBaseSha?.trim() ||
    undefined
  );
}

export function buildDispatchPreviewParamsForRun(
  run: Pick<
    Run,
    | 'qa'
    | 'qaMode'
    | 'project'
    | 'flowType'
    | 'reviewValidationDepth'
    | 'ticketOrPr'
    | 'familyId'
    | 'lane'
    | 'variant'
    | 'slotId'
    | 'allowedSlots'
    | 'branch'
    | 'prepareProfile'
    | 'app'
    | 'mode'
    | 'domain'
    | 'executionTemplateId'
    | 'pressureOverride'
  > &
    Partial<Pick<Run, 'startRef' | 'preWorkBaseSha'>>,
): DispatchPreviewParams {
  // For PR-bound flows the run's branch IS the PR head, so pass it as
  // targetBranch so findBestSlot's score flips the stale penalty into a
  // bonus for slots already on that branch (matches dispatch.candidates).
  const targetBranch =
    (run.flowType === 'review-pr' || run.flowType === 'pr-complete') && run.branch
      ? run.branch
      : undefined;
  const baseSha = resolveRunBaseSha(run);
  return {
    ...(run.qa
      ? { qaProfileId: run.qa.profile.id, qaInputs: run.qa.inputs, qaMode: run.qaMode }
      : {}),
    project: run.project,
    flowType: run.flowType,
    reviewValidationDepth: run.reviewValidationDepth,
    ticketOrPr: run.ticketOrPr,
    familyId: run.familyId,
    lane: run.lane,
    variant: run.variant ?? null,
    slotId: run.slotId || undefined,
    mode: run.mode || undefined,
    domain: run.domain || undefined,
    executionTemplateId: run.executionTemplateId || undefined,
    app: run.app || undefined,
    prepareProfile: run.prepareProfile || undefined,
    allowedSlots: run.allowedSlots && run.allowedSlots.length > 0 ? run.allowedSlots : undefined,
    targetBranch,
    ...(baseSha ? { baseSha } : {}),
    // Wire shape only. The persisted audit principal travels through the
    // internal dispatchPreview option, never through preview params.
    ...(run.pressureOverride
      ? {
          pressureOverride: {
            machine: run.pressureOverride.machine,
            pressureGeneration: run.pressureOverride.pressureGeneration,
            reason: run.pressureOverride.reason,
          },
        }
      : {}),
  };
}
export function determineSelectionMethodForRun(
  run: Pick<Run, 'flowType'>,
  requestedSlotId: string | undefined,
  projectSlots: Array<Pick<Run, never> & { lifecycle: string; slot: string }>,
  slotId: string,
): 'user-specified' | 'affinity' | 'scored' {
  if (requestedSlotId) return 'user-specified';
  return (run.flowType === 'pr-complete' || run.flowType === 'review-pr') &&
    projectSlots.some((s) => s.lifecycle === 'held' && s.slot === slotId)
    ? 'affinity'
    : 'scored';
}
/** The runner and model the run names itself ('unknown' names none): what slot checks such as the node catalog compare. */
export function runExplicitRunnerModel(run: Pick<Run, 'metrics'>): {
  runner?: string;
  model?: string;
} {
  return {
    ...(run.metrics.runner ? { runner: normalizeRunner(run.metrics.runner) } : {}),
    ...(run.metrics.model && run.metrics.model !== 'unknown' ? { model: run.metrics.model } : {}),
  };
}

export function resolveRunDispatchRunnerModel(
  run: Pick<Run, 'metrics'>,
  preview: { runner: string; model: string },
): { runner: string; model: string } {
  const explicitRunner = run.metrics.runner ? normalizeRunner(run.metrics.runner) : null;
  const runner = explicitRunner ?? normalizeRunner(preview.runner);
  const explicitModel =
    run.metrics.model && run.metrics.model !== 'unknown' ? run.metrics.model : null;
  const previewModel = preview.model && preview.model !== 'unknown' ? preview.model : null;
  const previewMatchesExplicitRunner =
    !explicitRunner || explicitRunner === normalizeRunner(preview.runner);
  const model =
    explicitModel ||
    (explicitRunner ? runnerDefaultModel(runner) : null) ||
    (previewMatchesExplicitRunner ? previewModel : null) ||
    runnerDefaultModel(runner) ||
    'unknown';
  return { runner, model };
}

/** A native run that names no runner takes the slot's, so FIND_SLOT refuses the slot before claiming it. */
export function assertNativeRunForSlot(
  run: Pick<Run, 'transport' | 'metrics'>,
  slotRunner: string | undefined,
): void {
  assertRunnerTransport(
    resolveRunDispatchRunnerModel(run, { runner: slotRunner ?? '', model: '' }).runner,
    run.transport ?? 'tmux',
  );
}
export function resolveCIWatchTerminalPatch(outcome?: {
  result?: 'passed' | 'failed' | 'blocked' | 'comments' | 'aborted' | 'timeout';
}): Partial<Run> | null {
  if (!outcome) return null;
  if (outcome.result === 'blocked') {
    return {
      status: 'blocked',
      metrics: {
        outcome: 'partial',
      } as Run['metrics'],
    };
  }
  if (outcome.result === 'failed') {
    return {
      metrics: {
        outcome: 'failure',
      } as Run['metrics'],
    };
  }
  if (outcome.result === 'comments') {
    return {
      metrics: {
        outcome: 'success',
      } as Run['metrics'],
    };
  }
  return null;
}
