// The operator-only display of an eval trial on run reads. Worker, capsule and judge inputs never
// read it; it names the reference answer.
import { readFile } from 'node:fs/promises';

import {
  buildEvalRunDisplay,
  type EvalRunDisplay,
  isEvalExperimentManifest,
  type Run,
} from '@farmslot/protocol';

import { beginColdPeek, endColdPeek } from '../runs/store/cold-values.js';

type EvalTrialLink = NonNullable<NonNullable<Run['engineState']>['evalExperiment']>;

/** How long an unreadable manifest, or one without the trial, is left alone. */
const RETRY_MS = 60_000;
const MAX_PARALLEL_READS = 8;

/** A trial's display never changes once read: its experiment freezes the case before it starts. */
const hydrated = new Map<string, EvalRunDisplay>();
/** When a trial whose manifest did not name it may be read again. */
const retryAt = new Map<string, number>();
const manifestReads = new Map<string, Promise<unknown>>();

/** Label `eval.trial.start` generates for a strategy the operator did not name. */
const GENERATED_LABEL = /^candidate [0-9a-f]{8}$/;

const trialKey = ({ experimentManifestPath, experimentKey, trialId }: EvalTrialLink) =>
  JSON.stringify([experimentManifestPath, experimentKey, trialId]);

async function parseManifest(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf-8'));
  } catch {
    // An experiment that was deleted, moved to an unmounted volume or cut short: the run is still
    // served, under its opaque ticket, and the file is read again after RETRY_MS.
    return undefined;
  }
}

/** One read per manifest at a time, whoever asks. */
function readManifest(file: string): Promise<unknown> {
  const known = manifestReads.get(file);
  if (known) return known;
  const read = parseManifest(file).finally(() => manifestReads.delete(file));
  manifestReads.set(file, read);
  return read;
}

/** Undefined unless the manifest is this trial's own experiment. */
function trialDisplay(link: EvalTrialLink, manifest: unknown): EvalRunDisplay | undefined {
  if (!isEvalExperimentManifest(manifest)) return undefined;
  const { experimentId, experimentKey, candidateStrategies, trials } = manifest;
  if (experimentId !== link.experimentId || experimentKey !== link.experimentKey) return undefined;
  const trial = trials.find(({ trialId }) => trialId === link.trialId);
  const strategy =
    trial && candidateStrategies.find(({ strategyId }) => strategyId === trial.strategyId);
  if (!trial || !strategy) return undefined;
  return buildEvalRunDisplay(manifest.case, {
    label: GENERATED_LABEL.test(strategy.label) ? undefined : strategy.label,
    recipeLibraries: link.recipeLibraries ?? trial.recipeLibraries,
    blind: link.blind,
  });
}

/** The display a trial still waits for, for `evalRunDisplayRead`. Undefined for any other run. */
export function awaitedEvalRunDisplay(run: Run): string | undefined {
  const link = run.engineState?.evalExperiment;
  if (!link || link.display) return undefined;
  const key = trialKey(link);
  return hydrated.has(key) ? undefined : key;
}

/** Whether a display that was awaited has been read since. */
export function evalRunDisplayRead(awaited: string): boolean {
  return hydrated.has(awaited);
}

/** The trials to read, by their manifest. Finished runs keep their large values compressed. */
function unreadTrials(runs: readonly Run[]): Map<string, EvalTrialLink[]> {
  const byManifest = new Map<string, EvalTrialLink[]>();
  beginColdPeek();
  try {
    for (const run of runs) {
      const link = run.engineState?.evalExperiment;
      const key = awaitedEvalRunDisplay(run);
      if (!link || !key || (retryAt.get(key) ?? 0) > Date.now()) continue;
      const links = byManifest.get(link.experimentManifestPath);
      if (links) links.push(link);
      else byManifest.set(link.experimentManifestPath, [link]);
    }
  } finally {
    endColdPeek();
  }
  return byManifest;
}

/**
 * Read the displays these runs lack, off the event loop, for `withEvalRunDisplay` to serve. The
 * gateway does so for every run at startup, since later trials record theirs; run.get and the
 * family page do for the runs they open. Lists only ever serve what was read.
 */
export async function hydrateEvalRunDisplays(runs: readonly Run[]): Promise<void> {
  const waiting = [...unreadTrials(runs)];
  const work = async () => {
    for (let next = waiting.pop(); next; next = waiting.pop()) {
      const [file, links] = next;
      const manifest = await readManifest(file);
      for (const link of links) {
        const key = trialKey(link);
        const display = trialDisplay(link, manifest);
        if (display) hydrated.set(key, display);
        if (display) retryAt.delete(key);
        else retryAt.set(key, Date.now() + RETRY_MS);
      }
    }
  };
  await Promise.all(Array.from({ length: MAX_PARALLEL_READS }, work));
}

/**
 * The run as an operator reads it: a trial started before its display was recorded gets the one
 * hydrated from its experiment manifest. The stored run is not changed, and any other run is
 * returned as it is.
 */
export function withEvalRunDisplay(run: Run): Run {
  const link = run.engineState?.evalExperiment;
  if (!link || link.display) return run;
  const display = hydrated.get(trialKey(link));
  if (!display) return run;
  return {
    ...run,
    engineState: { ...run.engineState, evalExperiment: { ...link, display } },
  };
}

/** `withEvalRunDisplay` for one run, reading its manifest first when needed. */
export async function hydratedEvalRun(run: Run): Promise<Run> {
  if (awaitedEvalRunDisplay(run)) await hydrateEvalRunDisplays([run]);
  return withEvalRunDisplay(run);
}
