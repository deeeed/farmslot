import { randomUUID } from 'node:crypto';
import { open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { isTerminalRunStatus, type ParkedRunCommits, type Run } from '@farmslot/protocol';
import { appendDecisionHistoryFile, decisionHistoryFile } from '@farmslot/run-bundle';

import { assertPRRunActivation } from '../../backlog/pr-admission.js';
import { invalidateLiveRecipeContextMemo } from '../../live-recipe/context.js';
import { captureRunResources, publishRunResources } from '../../resources/run-changes.js';
import { assertRunNotArchiving } from '../../run-lifecycle/archive-fence.js';

import { getRunWithArchived, recordArchivedRunWrite } from './archive-cache.js';
import { prSettlementCleared } from './classification.js';
import { retainDecisionHistory } from './decision-history.js';
import { normalizePersistedRun } from './normalize.js';
import { archivedRunsDirectory, runsDirectory } from './paths.js';
import { enqueueRunWrite, persistBody } from './persistence.js';
import { getAllRuns, getRun, syncRunIndexes } from './state.js';
import {
  type RetainedArtifactBackfill,
  RetainedRunWriteConflict,
  type RunPublicationMutation,
} from './types.js';

async function commitLiveRetainedSnapshot(
  id: string,
  live: Run,
  snapshot: Run,
  baseline: Run,
  previousResources: ReturnType<typeof captureRunResources>,
  assertCurrent: (run: Run) => void,
  inputsCurrent?: () => Promise<void>,
): Promise<Run> {
  const assertUnchanged = () => {
    assertCurrent(live);
    if (getRun(id) !== live || !isDeepStrictEqual(live, baseline))
      throw new RetainedRunWriteConflict('Run changed during publication persistence');
  };
  // Checked before the rename, so a raced snapshot never reaches disk, and again after it.
  await persistBody(live, snapshot, true, assertUnchanged, inputsCurrent);
  try {
    assertUnchanged();
  } catch (error) {
    // Keep the current execution authoritative if a runtime/auth change raced the write.
    await persistBody(live, live, true);
    throw error;
  }
  Object.assign(live, snapshot);
  syncRunIndexes(live);
  invalidateLiveRecipeContextMemo(id);
  publishRunResources(captureRunResources(live), previousResources);
  return live;
}

async function commitArchivedRetainedSnapshot(
  id: string,
  file: string,
  authority: Run,
  snapshot: Run,
  previousResources: ReturnType<typeof captureRunResources>,
  assertCurrent: (run: Run) => void,
  inputsCurrent?: () => Promise<void>,
): Promise<Run> {
  const temporary = `${file}.tmp.${randomUUID()}`;
  const raw = JSON.stringify(snapshot, null, 2);
  await writeFile(temporary, raw, { mode: 0o600 });
  const handle = await open(temporary, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await inputsCurrent?.();
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  assertCurrent(authority);
  if (getRun(id)) throw new Error('Archived publication run was restored during persistence');
  await rename(temporary, file);
  recordArchivedRunWrite(id, raw);
  publishRunResources(captureRunResources(snapshot), previousResources);
  const directory = await open(archivedRunsDirectory(), 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
  return snapshot;
}

/** Narrow callers share the existing per-run durable mutation queue. */
async function commitRetainedRunMutation(
  id: string,
  build: (run: Run) => Run,
  assertCurrent: (run: Run) => void,
  validateActivation = true,
  inputsCurrent?: () => Promise<void>,
): Promise<Run> {
  let committed!: Run;
  await enqueueRunWrite(id, async () => {
    const live = getRun(id);
    const file = path.join(archivedRunsDirectory(), `${id}.json`);
    // Read the raw archive so load-time migrations do not rewrite historical execution.
    const run: Run = live ?? JSON.parse(await readFile(file, 'utf-8'));
    if (run.id !== id) throw new Error('Publication run identity changed');
    const authority = live ?? structuredClone(run);
    if (!live) normalizePersistedRun(authority);
    assertCurrent(authority);
    const previousResources = captureRunResources(run);
    const snapshot = build(run);
    if (live && validateActivation && !isTerminalRunStatus(snapshot.status))
      assertPRRunActivation(snapshot, getAllRuns());
    const retired = retainDecisionHistory(run, snapshot.decisions);
    appendDecisionHistoryFile(
      decisionHistoryFile(live ? path.join(runsDirectory(), `${id}.json`) : file),
      retired,
    );
    if (retired.length) {
      snapshot.decisionHistoryCount = (run.decisionHistoryCount ?? 0) + retired.length;
      // If persistence races and rolls back, the appended audit rows still exist.
      if (live) live.decisionHistoryCount = snapshot.decisionHistoryCount;
    }
    const baseline = structuredClone(run);
    committed = live
      ? await commitLiveRetainedSnapshot(
          id,
          live,
          snapshot,
          baseline,
          previousResources,
          assertCurrent,
          inputsCurrent,
        )
      : await commitArchivedRetainedSnapshot(
          id,
          file,
          authority,
          snapshot,
          previousResources,
          assertCurrent,
          inputsCurrent,
        );
  });
  return committed;
}

/** Claim the stopped source once, including when its result record was archived. */
export async function claimReviewWorkspaceTransfer(
  id: string,
  expected: NonNullable<Run['reviewWorkspace']>,
  successor: NonNullable<NonNullable<Run['reviewWorkspace']>['transferredTo']>,
  assertCurrent: (prior: Run) => void,
): Promise<Run> {
  const check = (run: Run) => {
    assertRunNotArchiving(id);
    assertCurrent(run);
    const { transferredTo, ...binding } = run.reviewWorkspace ?? {};
    const expectedBinding = { ...expected };
    delete expectedBinding.transferredTo;
    if (
      !isTerminalRunStatus(run.status) ||
      !run.reviewWorkspace?.executionStoppedAt ||
      run.reviewWorkspace.cleanedAt ||
      run.reviewWorkspace.retirement ||
      !isDeepStrictEqual(binding, expectedBinding) ||
      (transferredTo && !isDeepStrictEqual(transferredTo, successor))
    )
      throw new Error('Retained review workspace is unavailable or already transferred');
  };
  return commitRetainedRunMutation(
    id,
    (run) => ({
      ...run,
      reviewWorkspace: { ...run.reviewWorkspace!, transferredTo: successor },
    }),
    check,
  );
}

/**
 * A continuation that never launched gives the workspace it claimed back to the live run it came
 * from, so that run's retained checkout and reviewer stay continuable.
 */
export async function returnReviewWorkspaceTransfer(
  predecessorId: string,
  successorId: string,
): Promise<Run> {
  return commitRetainedRunMutation(
    predecessorId,
    (run) => {
      const { transferredTo: _returned, ...workspace } = run.reviewWorkspace!;
      return { ...run, reviewWorkspace: workspace };
    },
    (run) => {
      // Only a live predecessor takes it back: an archived one has nothing to reclaim it.
      assertRunNotArchiving(predecessorId);
      if (getRun(predecessorId) !== run)
        throw new Error('An archived review cannot take its workspace back');
      if (run.reviewWorkspace?.transferredTo?.runId !== successorId)
        throw new Error('Retained review workspace is not held by this continuation');
    },
  );
}

/** Retention records the restore manifest without evicting live or archived history. */
export async function recordRunStorageArchive(id: string, manifest: string): Promise<void> {
  const url = pathToFileURL(manifest).href;
  await commitRetainedRunMutation(
    id,
    (run) =>
      run.links?.some((link) => link.url === url)
        ? run
        : { ...run, links: [...(run.links ?? []), { label: 'Storage archive', url }] },
    // A descriptive link grants no lifecycle authority; staging checks ownership separately.
    () => undefined,
  );
}

/**
 * A release parked a run's own branch commits. Written durably on the live or
 * archived run, every attempt, before the slot resets.
 */
export async function recordParkedRunCommits(
  id: string,
  record: ParkedRunCommits,
  beforeRef?: string,
): Promise<void> {
  await commitRetainedRunMutation(
    id,
    (run) => {
      const existing = run.parkedCommits?.find((entry) => entry.ref === record.ref);
      if (existing)
        return record.prunedAt
          ? {
              ...run,
              parkedCommits: run.parkedCommits?.map((entry) =>
                entry.ref === record.ref ? record : entry,
              ),
            }
          : run;
      const records = [...(run.parkedCommits ?? [])];
      // Historical backfill must not replace the already authoritative replay head.
      const before = beforeRef ? records.findIndex((entry) => entry.ref === beforeRef) : -1;
      records.splice(before < 0 ? records.length : before, 0, record);
      return { ...run, parkedCommits: records };
    },
    // A parking receipt grants no lifecycle authority; the release claim checks ownership.
    () => undefined,
  );
}

/** Ownership release records its checkout without rewriting archived execution. */
export async function recordRunReleasedCheckout(
  id: string,
  checkout: NonNullable<Run['releasedCheckout']>,
): Promise<void> {
  await commitRetainedRunMutation(
    id,
    (run) => ({ ...run, releasedCheckout: checkout }),
    () => undefined,
  );
}

/** Backfill retained bytes without rewriting live or archived execution history. */
export async function recordRetainedArtifactBackfill(
  id: string,
  input: RetainedArtifactBackfill,
): Promise<void> {
  await commitRetainedRunMutation(
    id,
    (run) => {
      if (!run.output)
        throw new Error('Run output changed during retention. Retry the current snapshot.');
      return {
        ...run,
        artifactBundle: input.ref,
        output: {
          ...run.output,
          artifactBundle: input.ref,
          retentionMissingData: input.missingData,
        },
      };
    },
    (run) => {
      if (
        run.taskFile !== input.taskFile ||
        run.engineState?.generation !== input.generation ||
        run.output?.manifestDigest !== input.manifestDigest
      )
        throw new Error('Run output changed during retention. Retry the current snapshot.');
    },
  );
}

/** Only follow-up delivery state may change on an archived review. */
export async function updateQaFollowUp(
  id: string,
  patch: Partial<
    Pick<
      NonNullable<Run['qaAfterReview']>,
      'state' | 'teamId' | 'submissionId' | 'intentId' | 'error'
    >
  >,
): Promise<boolean> {
  let changed = false;
  await enqueueRunWrite(id, async () => {
    const run = await getRunWithArchived(id);
    if (!run?.qaAfterReview) return;
    const next = { ...run.qaAfterReview, ...patch };
    if (isDeepStrictEqual(run.qaAfterReview, next)) return;
    next.checkedAt = new Date().toISOString();
    if (getRun(id) === run) {
      run.qaAfterReview = next;
      publishRunResources(captureRunResources(run));
      await persistBody(run);
    } else {
      const file = path.join(archivedRunsDirectory(), `${run.id}.json`);
      const temporary = `${file}.tmp.${randomUUID()}`;
      const raw = JSON.stringify({ ...run, qaAfterReview: next }, null, 2);
      await writeFile(temporary, raw, { mode: 0o600 });
      await rename(temporary, file);
      recordArchivedRunWrite(run.id, raw);
      publishRunResources(captureRunResources(run));
    }
    changed = true;
  });
  return changed;
}

/** Publication receipts remain durable when the source review is archived. */
export async function updateReviewPublication(
  id: string,
  patch: Partial<Pick<NonNullable<Run['reviewPublication']>, 'receipt' | 'error'>>,
): Promise<void> {
  await enqueueRunWrite(id, async () => {
    const run = await getRunWithArchived(id);
    if (!run) throw new Error('Review run is unavailable');
    const publication = { ...run.reviewPublication, ...patch, checkedAt: new Date().toISOString() };
    if (getRun(id) === run) {
      run.reviewPublication = publication;
      publishRunResources(captureRunResources(run));
      await persistBody(run);
    } else {
      const file = path.join(archivedRunsDirectory(), `${run.id}.json`);
      const temporary = `${file}.tmp.${randomUUID()}`;
      const raw = JSON.stringify({ ...run, reviewPublication: publication }, null, 2);
      await writeFile(temporary, raw, { mode: 0o600 });
      await rename(temporary, file);
      recordArchivedRunWrite(run.id, raw);
      publishRunResources(captureRunResources(run));
    }
  });
}

/** Use the run store's durable transaction for debrief dispatch and candidate admission. */
export async function commitRunTaskDebrief(
  id: string,
  build: (run: Run) => Partial<Pick<Run, 'taskDebrief' | 'priorTaskDebriefBundles' | 'decisions'>>,
  assertCurrent: (run: Run) => void,
): Promise<Run> {
  return commitLiveRunFields(id, build, assertCurrent);
}

/**
 * Completion and provider usage can update unrelated run fields during fsync. Rebuild against
 * the new live run and recheck the caller's condition on every retry.
 */
async function commitLiveRunFields(
  id: string,
  build: (run: Run) => Partial<Run>,
  assertCurrent: (run: Run) => void,
  inputsCurrent?: () => Promise<void>,
): Promise<Run> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await commitRetainedRunMutation(
        id,
        (run) => ({ ...run, ...build(run) }),
        assertCurrent,
        false,
        inputsCurrent,
      );
    } catch (error) {
      if (!(error instanceof RetainedRunWriteConflict) || attempt === 4) throw error;
    }
  }
}

/**
 * Save a blind trial's recipe library selection before its worker launches. Once the record is
 * written and synced, `assertLaunchInputs` rechecks the launch's inputs, then `assertCurrent`
 * runs against the live record immediately before the rename and again after it, so a choice
 * refused or superseded before the rename never reaches disk. Replay supersedes in the run's
 * write turn (`inRunWriteTurn`), so it cannot land between that check and the rename.
 */
export function commitRunEvalLibraryBinding(
  id: string,
  build: (run: Run) => Pick<Run, 'engineState'>,
  assertCurrent: (run: Run) => void,
  assertLaunchInputs: () => Promise<void>,
): Promise<Run> {
  return commitLiveRunFields(id, build, assertCurrent, assertLaunchInputs);
}

/** Publication-only transaction. Archived execution is never loaded into the live map. */
export function commitRunPublication(
  id: string,
  build: (run: Run) => RunPublicationMutation,
  assertCurrent: (run: Run) => void = () => {},
): Promise<Run> {
  return commitRetainedRunMutation(
    id,
    (run) => {
      const patch = build(run);
      return {
        ...run,
        ...prSettlementCleared(run, patch),
        prNumber: patch.prNumber,
        links: patch.links,
        prPublications: patch.prPublications,
        ...(patch.publishGate
          ? { engineState: { ...run.engineState, publishGate: patch.publishGate } }
          : {}),
        ...(patch.decisions ? { decisions: patch.decisions } : {}),
      };
    },
    assertCurrent,
  );
}

/** Persist all attachment links before exposing them; execution and proof stay byte-preserved. */
export function commitRunGraphAttachment(
  id: string,
  binding: Pick<Run, 'workGraphId' | 'workNodeId' | 'stack'>,
  assertCurrent: (run: Run) => void,
): Promise<Run> {
  return commitRetainedRunMutation(id, (run) => ({ ...run, ...binding }), assertCurrent);
}
