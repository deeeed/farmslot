import path from 'node:path';

import {
  evalHarnessSourceEntry,
  type EvalPackageAxisRef,
  type Run,
  type SourceLockEntry,
} from '@farmslot/protocol';
import {
  currentProjectSources,
  resolveSourceBinding,
  sourceExecutionEnvironment,
} from '@farmslot/slot-config';

import { shellQuote } from '../core/tmux.js';

export type HarnessRunSources = Pick<Run, 'sourceProvenance' | 'sourcePlan'>;

/** The fields of a project `eval_harnesses` entry a locked harness reads. */
export interface HarnessCatalogFields {
  source?: string;
  repo_url?: string;
  local_path?: string;
  path?: string;
  default_ref?: string;
}

export interface MaterializedHarness {
  command: string;
  harnessDir: string;
  resolvedShaCommand?: string;
  sourceEnvironment?: Record<string, string>;
}

/** A shell harness script or a provider package root both make a usable harness root. */
export function harnessRootPresent(harnessDir: string): string {
  return `{ test -x ${shellQuote(path.join(harnessDir, 'scripts', 'recipe-harness.sh'))} || test -f ${shellQuote(path.join(harnessDir, 'package.json'))}; }`;
}

export function harnessRootCheck(harnessDir: string): string {
  const present = harnessRootPresent(harnessDir);
  const message = `Eval harness root ${harnessDir} has neither scripts/recipe-harness.sh nor package.json`;
  return `{ ${present} || { echo ${shellQuote(message)} >&2; false; }; }`;
}

/** A source-only catalog entry (`source: <sourceId>`), or an axis named after a locked source. */
export function lockedHarnessSourceId(
  axis: EvalPackageAxisRef,
  catalog: HarnessCatalogFields | undefined,
  run: HarnessRunSources | undefined,
): string | undefined {
  const declared = evalHarnessSourceEntry(catalog);
  if (declared) return declared.sourceId;
  const name = axis.name?.trim();
  const locks = [
    currentProjectSources()?.materialization.lock,
    run?.sourceProvenance?.lock,
    run?.sourcePlan?.lock,
  ];
  return name && locks.some((lock) => lock?.entries.some((entry) => entry.sourceId === name))
    ? name
    : undefined;
}

/** A requested branch, ref or commit must name exactly what the run locked. */
function lockedRefMatches(requested: string, entry: SourceLockEntry): boolean {
  const ref = requested.replace(/^refs\/heads\//, '');
  return ref === entry.effectiveRef || ref.toLowerCase() === entry.commit;
}

/** Only the run's verified source materialization may supply a declared harness source. */
export function materializeLockedHarness(
  axis: EvalPackageAxisRef,
  sourceId: string,
  catalog: HarnessCatalogFields | undefined,
): MaterializedHarness {
  const sources = currentProjectSources();
  if (!sources)
    throw new Error(`Eval harness source "${sourceId}" has no verified binding in this run's lock`);
  const entry = evalHarnessSourceEntry(catalog)?.entry ?? (catalog?.path?.trim() || '.');
  const binding = resolveSourceBinding({ sourceId, entry }, sources.materialization);
  const locked = sources.materialization.lock.entries.find((item) => item.sourceId === sourceId)!;
  // Effective selectors only: axis hash and ref (both are recorded) override the catalog default.
  const axisSelectors = [axis.hash, axis.ref]
    .map((value) => value?.trim())
    .filter((value): value is string => !!value);
  const fallback = catalog?.default_ref?.trim();
  const requested = axisSelectors.length ? axisSelectors : fallback ? [fallback] : [];
  // Refuse before the hook runs: recording one ref while executing another is never allowed.
  for (const value of requested)
    if (!lockedRefMatches(value, locked))
      throw new Error(
        `Eval harness ref ${value} does not match locked source "${sourceId}" (${locked.effectiveRef} at ${locked.commit})`,
      );
  const executionRoot = sources.execution?.roots[sourceId];
  if (sources.execution && !executionRoot)
    throw new Error(`Eval harness source "${sourceId}" is not materialized on the execution node`);
  const harnessDir = executionRoot ? path.join(executionRoot, binding.entry) : binding.root;
  return {
    harnessDir,
    command: harnessRootCheck(harnessDir),
    resolvedShaCommand: `printf '%s\\n' ${shellQuote(binding.commit)}`,
    sourceEnvironment: sourceExecutionEnvironment(sources),
  };
}
