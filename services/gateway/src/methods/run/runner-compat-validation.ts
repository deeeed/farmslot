import {
  DEFAULT_DEV_INTERACTIVE_PROFILE,
  type FlowType,
  isLightweightInteractiveDevRun,
  pipelineReviewOffReason,
  type RunCreateParams,
} from '@farmslot/protocol';
import { assertReviewSelection, resolveReviewDispatchDefaults } from '@farmslot/review-dispatch';

import type { loadProjectConfig } from '../../fleet/state.js';
import {
  assertSupportedRunnerSpelling,
  normalizeRunner,
  runnerDefaultModel,
  runnerSupportsEffort,
  runnerSupportsModel,
} from '../../runners/registry.js';

type ProjectConfig = Awaited<ReturnType<typeof loadProjectConfig>>;

/** Synchronously validate a review selection against the shared review-dispatch contract. */
export function validateReviewSelection(selection: {
  runner: string;
  model?: string | null;
  effort?: string | null;
  mode?: string | null;
}): void {
  const normalizedRunner = normalizeRunner(selection.runner);
  const rawModel = selection.model?.trim();
  const model = rawModel && rawModel !== 'unknown' ? rawModel : null;
  const rawEffort = selection.effort?.trim();
  const effort = rawEffort && rawEffort.toLowerCase() !== 'auto' ? rawEffort : null;
  assertReviewSelection({
    runner: normalizedRunner,
    model,
    effort,
    mode: selection.mode ?? 'cold',
  });
}

export function assertRunnerEffortCompatible(input: {
  label: string;
  runnerDisplay: string;
  normalizedRunner: string;
  model: string | null | undefined;
  effort: string | null | undefined;
  remediation: string;
}): void {
  const requestedEffort = input.effort?.trim();
  if (!requestedEffort || requestedEffort.toLowerCase() === 'auto') return;
  const effectiveModel =
    (input.model && input.model !== 'unknown' ? input.model : undefined) ??
    runnerDefaultModel(input.normalizedRunner) ??
    '';
  if (!runnerSupportsEffort(input.normalizedRunner, effectiveModel, requestedEffort)) {
    throw new Error(
      `${input.label} '${input.runnerDisplay}'${effectiveModel ? ` with model '${effectiveModel}'` : ''} does not support effort '${requestedEffort}' — ${input.remediation}`,
    );
  }
}

export function validateReviewSequenceCompatibility(
  reviewSequence: RunCreateParams['reviewSequence'],
): void {
  if (!reviewSequence?.length) return;
  for (const entry of reviewSequence) {
    if (!entry.runner) continue;
    assertSupportedRunnerSpelling(entry.runner);
    const entryRunner = normalizeRunner(entry.runner);
    if (entry.model && !runnerSupportsModel(entryRunner, entry.model)) {
      throw new Error(
        `review runner '${entry.runner}' does not support model '${entry.model}' — ` +
          `pick a compatible model in the dispatch UI or fix the call site.`,
      );
    }
    assertRunnerEffortCompatible({
      label: 'review runner',
      runnerDisplay: entry.runner,
      normalizedRunner: entryRunner,
      model: entry.model,
      effort: entry.effort,
      remediation:
        'omit effort or pick a compatible value in the dispatch UI or fix the call site.',
    });
    validateReviewSelection({
      runner: entryRunner,
      model: entry.model,
      effort: entry.effort,
      mode: entry.mode,
    });
  }
}

const AUTOMATIC_REVIEW_FLOWS: ReadonlySet<FlowType> = new Set(['dev', 'fix-bug', 'update-branch']);

function definedReviewFields(
  review: NonNullable<ProjectConfig>['review'] | undefined,
): NonNullable<ProjectConfig>['review'] | undefined {
  if (!review) return undefined;
  const defined: NonNullable<NonNullable<ProjectConfig>['review']> = {
    ...(review.runner !== undefined ? { runner: review.runner } : {}),
    ...(review.model !== undefined ? { model: review.model } : {}),
    ...(review.effort !== undefined ? { effort: review.effort } : {}),
    ...(review.mode !== undefined ? { mode: review.mode } : {}),
  };
  return Object.keys(defined).length > 0 ? defined : undefined;
}

/** Shift-left validation of the project's effective review selection when a run will invoke it. */
export function validateProjectReviewConfigSelection(
  projectConfig: ProjectConfig,
  params: Pick<
    RunCreateParams,
    | 'flowType'
    | 'mode'
    | 'runner'
    | 'model'
    | 'effort'
    | 'devInteractiveProfile'
    | 'completionPolicy'
    | 'pipelineReview'
    | 'reviewSequence'
  >,
): void {
  // review-pr has no automatic REVIEW step and uses executeReviewGate; its review IS the
  // worker. Explicit workers are already validated above; only validate defaults['review-pr']
  // when the caller omitted an explicit worker runner.
  if (params.flowType === 'review-pr') {
    if (params.runner) return;
    const fallback = projectConfig?.defaults?.['review-pr'];
    if (!fallback?.runner) return;
    validateReviewSelection({
      runner: fallback.runner,
      model: params.model ?? fallback.model ?? null,
      effort: params.effort ?? fallback.effort ?? null,
      mode: 'cold',
    });
    return;
  }
  if (params.reviewSequence?.length) return;
  if (!AUTOMATIC_REVIEW_FLOWS.has(params.flowType)) return;
  if (params.pipelineReview === 'none' || pipelineReviewOffReason(params)) return;
  const effectiveProfile =
    params.flowType === 'dev' && params.mode === 'interactive'
      ? (params.devInteractiveProfile ?? DEFAULT_DEV_INTERACTIVE_PROFILE)
      : params.devInteractiveProfile;
  if (
    isLightweightInteractiveDevRun({
      flowType: params.flowType,
      mode: params.mode,
      devInteractiveProfile: effectiveProfile,
    })
  )
    return;
  const review = definedReviewFields(projectConfig?.review);
  if (!review && !projectConfig?.defaults?.['review-pr']) return;
  const effective = resolveReviewDispatchDefaults(
    {
      name: projectConfig?.name ?? '',
      defaults: projectConfig?.defaults,
      ...(review ? { review } : {}),
    },
    'review-pr',
  );
  if (!effective.runner || effective.runner === 'same') return;
  validateReviewSelection({
    runner: effective.runner,
    model: effective.model ?? null,
    effort: effective.effort ?? null,
    mode: effective.mode ?? 'cold',
  });
}

export function assertWorkerReplayCompatibility(
  enabled: boolean,
  runner: string,
  model: string | null | undefined,
  effort: string | null | undefined,
): { clearIncompatibleEffort: boolean } {
  if (!enabled) return { clearIncompatibleEffort: false };
  if (model && !runnerSupportsModel(runner, model)) {
    throw new Error(
      `runner '${runner}' does not support model '${model}' — pick a compatible replay override`,
    );
  }
  const requestedEffort = effort?.trim();
  if (!requestedEffort || requestedEffort.toLowerCase() === 'auto') {
    return { clearIncompatibleEffort: false };
  }
  const effectiveModel =
    (model && model !== 'unknown' ? model : undefined) ?? runnerDefaultModel(runner) ?? '';
  return {
    clearIncompatibleEffort: !runnerSupportsEffort(runner, effectiveModel, requestedEffort),
  };
}
