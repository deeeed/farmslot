import fs from 'node:fs';
import path from 'node:path';

import {
  isTerminalRunStatus,
  nativeWorkerBindingIsHeld,
  type Run,
  type RunDecision,
} from '@farmslot/protocol';
import { decisionHistoryFile, readDecisionHistoryFile } from '@farmslot/run-bundle';

import { forgetRunListRow } from '../list-version.js';

import { indexEvalTrial, unindexEvalTrial } from './eval-trial-index.js';
import { archivedRunsDirectory, runsDirectory } from './paths.js';
import { notifyRunRemoved } from './run-observers.js';

export const runs = new Map<string, Run>();
const correlationRunIds = new Set<string>();
const nativeSlotRunIds = new Map<string, Set<string>>();
const nativeSlotByRunId = new Map<string, string>();

function isCorrelationCandidate(run: Run): boolean {
  return (
    !isTerminalRunStatus(run.status) ||
    Boolean(run.reviewWorkspace && !run.reviewWorkspace.cleanedAt)
  );
}

function isNativeSlotCandidate(run: Run): boolean {
  if (!run.slotId) return false;
  const hasNativeOwnership =
    run.transport === 'native' ||
    Boolean(run.nativeOwnerPrincipalId) ||
    Boolean(run.agentContexts?.some((context) => context.nativeSession));
  if (!hasNativeOwnership) return false;
  return (
    !isTerminalRunStatus(run.status) ||
    Boolean(run.agentContexts?.some((context) => nativeWorkerBindingIsHeld(context.nativeSession)))
  );
}

export function unindexRun(id: string): void {
  unindexEvalTrial(id);
  correlationRunIds.delete(id);
  const previousSlot = nativeSlotByRunId.get(id);
  if (previousSlot !== undefined) {
    const slotSet = nativeSlotRunIds.get(previousSlot);
    slotSet?.delete(id);
    if (slotSet && slotSet.size === 0) nativeSlotRunIds.delete(previousSlot);
    nativeSlotByRunId.delete(id);
  }
}

export function syncRunIndexes(run: Run): void {
  indexEvalTrial(run);
  if (isCorrelationCandidate(run)) correlationRunIds.add(run.id);
  else correlationRunIds.delete(run.id);

  const previousSlot = nativeSlotByRunId.get(run.id);
  const nextSlot = isNativeSlotCandidate(run) ? run.slotId! : undefined;
  if (previousSlot !== nextSlot) {
    if (previousSlot !== undefined) {
      const prevSet = nativeSlotRunIds.get(previousSlot);
      prevSet?.delete(run.id);
      if (prevSet && prevSet.size === 0) nativeSlotRunIds.delete(previousSlot);
      nativeSlotByRunId.delete(run.id);
    }
    if (nextSlot !== undefined) {
      let nextSet = nativeSlotRunIds.get(nextSlot);
      if (!nextSet) {
        nextSet = new Set<string>();
        nativeSlotRunIds.set(nextSlot, nextSet);
      }
      nextSet.add(run.id);
      nativeSlotByRunId.set(run.id, nextSlot);
    }
  }
}

/** Take a run out of the live store, and with it the list row derived for it. */
export function removeLiveRun(id: string): void {
  runs.delete(id);
  unindexRun(id);
  forgetRunListRow(id);
  notifyRunRemoved(id);
}

/** Read audit rows on demand, including archived runs. No routine run read loads the journal. */
export function readDecisionHistory(id: string): RunDecision[] {
  const live = decisionHistoryFile(path.join(runsDirectory(), `${id}.json`));
  const file =
    runs.has(id) || fs.existsSync(live)
      ? live
      : decisionHistoryFile(path.join(archivedRunsDirectory(), `${id}.json`));
  return readDecisionHistoryFile(file);
}

export function getRun(id: string): Run | undefined {
  return runs.get(id);
}

export function getAllRuns(): Run[] {
  return [...runs.values()];
}

/** Active runs and runs retaining an uncleaned review workspace, independent of total run count. */
export function getCorrelationRuns(): Run[] {
  const result: Run[] = [];
  for (const id of correlationRunIds) {
    const run = runs.get(id);
    if (!run || !isCorrelationCandidate(run)) {
      correlationRunIds.delete(id);
      continue;
    }
    result.push(run);
  }
  return result;
}

/** Active or held native-owned runs bound to `slotId`, independent of total run count. */
export function getNativeRunsForSlot(slotId: string): Run[] {
  const ids = nativeSlotRunIds.get(slotId);
  if (!ids || ids.size === 0) return [];
  const result: Run[] = [];
  for (const id of ids) {
    const run = runs.get(id);
    if (!run || !isNativeSlotCandidate(run) || run.slotId !== slotId) {
      if (run) syncRunIndexes(run);
      else unindexRun(id);
      continue;
    }
    result.push(run);
  }
  return result;
}

/** Live runs in the order asked. Repeated ids are served once; ids with no live run are skipped. */
export function getLiveRunsByIds(ids: readonly string[]): Run[] {
  const seen = new Set<string>();
  const found: Run[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const run = runs.get(id);
    if (run) found.push(run);
  }
  return found;
}
