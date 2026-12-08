import type { RunCreateParams } from '@farmslot/protocol';

import {
  assertSupportedRunnerSpelling,
  normalizeRunner,
  runnerDefaultModel,
  runnerSupportsEffort,
  runnerSupportsModel,
} from '../../runners/registry.js';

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
  }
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
