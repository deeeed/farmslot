// The operator-only display of an eval trial on run reads. Worker, capsule and judge inputs never
// read it; it names the reference answer.
import { readFileSync } from 'node:fs';

import {
  buildEvalRunDisplay,
  type EvalRunDisplay,
  isEvalExperimentManifest,
  type Run,
} from '@farmslot/protocol';

type EvalTrialLink = NonNullable<NonNullable<Run['engineState']>['evalExperiment']>;

/** A trial's display never changes once read: its experiment freezes the case before it starts. */
const hydrated = new Map<string, EvalRunDisplay>();

/** Label `eval.trial.start` generates for a strategy the operator did not name. */
const GENERATED_LABEL = /^candidate [0-9a-f]{8}$/;

function readTrialDisplay(link: EvalTrialLink): EvalRunDisplay | undefined {
  const key = JSON.stringify([link.experimentManifestPath, link.trialId]);
  const known = hydrated.get(key);
  if (known) return known;
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(link.experimentManifestPath, 'utf-8'));
  } catch {
    // An experiment that was deleted, moved to an unmounted volume or cut short: the run is still
    // served, under its opaque ticket. The next change of the run reads the file again.
    return undefined;
  }
  if (!isEvalExperimentManifest(manifest)) return undefined;
  const trial = manifest.trials.find(({ trialId }) => trialId === link.trialId);
  const label = manifest.candidateStrategies.find(
    ({ strategyId }) => strategyId === trial?.strategyId,
  )?.label;
  const display = buildEvalRunDisplay(manifest.case, {
    label: label && !GENERATED_LABEL.test(label) ? label : undefined,
    recipeLibraries: link.recipeLibraries ?? trial?.recipeLibraries,
    blind: link.blind,
  });
  hydrated.set(key, display);
  return display;
}

/**
 * The run as an operator reads it: a trial started before its display was recorded gets it from
 * its experiment manifest. The stored run is not changed, and any other run is returned as it is.
 */
export function withEvalRunDisplay(run: Run): Run {
  const link = run.engineState?.evalExperiment;
  if (!link || link.display) return run;
  const display = readTrialDisplay(link);
  if (!display) return run;
  return {
    ...run,
    engineState: { ...run.engineState, evalExperiment: { ...link, display } },
  };
}
