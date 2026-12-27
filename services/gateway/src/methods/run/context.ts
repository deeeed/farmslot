import { runEvidencePending } from '@farmslot/adapter-sdk/evidence';
import {
  type ArtifactRef,
  attachRunListSummaries,
  type LiveRecipeContext,
  operatorRunView,
  type RecipeRunArtifactGroup,
  reviewChainForRun,
  type Run,
  type RunForSlotParams,
  type RunForSlotResult,
  type RunGetParams,
  type RunGetResult,
  runListPage,
  type RunListParams,
  type RunListResult,
  type RunRecipeRunsForRunParams,
  type RunRecipeRunsForRunResult,
  type RunRecipeRunsForSlotParams,
  type RunRecipeRunsForSlotResult,
  runRecoveryHints,
  TASK_DIRECTORY_LAYOUT,
} from '@farmslot/protocol';

import {
  selectSingleActiveRunForSlot,
  SKIP_ACTIVE_RUN_SELECTION,
} from '../../core/active-run-selection.js';
import { GatewayMethodError } from '../../core/method-error.js';
import {
  hydratedEvalRun,
  hydrateEvalRunDisplays,
  withEvalRunDisplay,
} from '../../evals/run-display.js';
import { loadFleetStatus } from '../../fleet/state.js';
import { attachRetainedLiveRecipeContext } from '../../live-recipe/context.js';
import { readPendingRecipeFlow } from '../../live-recipe/pending-flow.js';
import { reviewChainWithMetrics } from '../../review/chain-metadata.js';
import { attachReviewRoundBudget } from '../../review/review-round-budget.js';
import { outputManifestDigest } from '../../run-completion/output.js';
import {
  retainedRecipeRunGroups,
  retainedRunArtifactManifest,
  retainedRunBundleRef,
  selectedRetainedRecipeGroup,
} from '../../run-completion/retained-artifacts.js';
import {
  presentTaskDebriefHistory,
  readTaskDebriefSidecar,
  taskDebriefEvidenceBundle,
} from '../../run-completion/task-debrief.js';
import { inspectedRun } from '../../run-engine/gate-inspection.js';
import { enrichDecisionsWithGateSummary } from '../../run-engine/gate-summary.js';
import { readCostAccountingRevision } from '../../runs/cost-accounting-revision.js';
import {
  runListIdsPage,
  runListVersion,
  runListVersions,
  servedRunListRow,
} from '../../runs/list-version.js';
import {
  getAllRuns,
  getLiveRunsByIds,
  getRun,
  getRunWithArchived,
  listRuns,
  listRunsForSlotHistory,
} from '../../runs/store.js';

import { evidenceCaptureLinks } from './evidence-capture-links.js';
import { readRunRecordedEvidence } from './evidence-review.js';

interface PresentedRun {
  run: Run;
  retainedArtifactsOffline?: string;
}

/** Serve a run to the UI with live-recipe context + lazy gate-summary backfill. */
async function presentRun(run: Run): Promise<PresentedRun> {
  run = presentTaskDebriefHistory(await hydratedEvalRun(inspectedRun(run)));
  if (run.repeatReviewContext) {
    const chain = reviewChainForRun(run);
    const records: Run[] = [];
    for (const entry of chain) {
      const record = entry.runId === run.id ? run : await getRunWithArchived(entry.runId);
      if (record) records.push(record);
    }
    const enriched = reviewChainWithMetrics(chain, records);
    const current = enriched.find((entry) => entry.runId === run.id);
    run = {
      ...run,
      repeatReviewContext: {
        ...run.repeatReviewContext,
        priorGenerations: enriched.filter((entry) => entry.runId !== run.id),
        currentMetrics: {
          durationMs: current?.durationMs,
          costUsd: current?.costUsd,
          costReason: current?.costReason,
          chainTotalCostUsd: current?.chainTotalCostUsd,
        },
      },
    };
  }
  if (run.artifactBundle || run.output?.artifactBundle) {
    let groups: RecipeRunArtifactGroup[];
    try {
      groups = await retainedRecipeRunGroups(run);
    } catch (error) {
      // An archived run whose volume is unmounted keeps its record readable; only the
      // retained evidence waits for the volume, and the result says so.
      if (!(error instanceof GatewayMethodError && error.code === 'RUN_ARTIFACTS_OFFLINE'))
        throw error;
      return {
        run: enrichDecisionsWithGateSummary({
          ...(await attachReviewRoundBudget(run)),
          liveRecipeContext: null,
        }),
        retainedArtifactsOffline: error.message,
      };
    }
    const selected = selectedRetainedRecipeGroup(groups);
    return {
      run: enrichDecisionsWithGateSummary({
        ...(await attachReviewRoundBudget(run)),
        liveRecipeContext: selected ?? null,
      }),
    };
  }
  return {
    run: enrichDecisionsWithGateSummary(
      attachRetainedLiveRecipeContext(await attachReviewRoundBudget(run)),
    ),
  };
}

function isReviewableTerminalRun(run: Run): boolean {
  return run.taskFile != null && (run.status === 'done' || run.status === 'failed');
}

/** Load-run binds a terminal run onto a slot via fleet currentRunId — honor that before history fallback. */
export function resolveBoundTerminalRunForSlot(
  currentRunId: string | null | undefined,
): Run | null {
  if (!currentRunId) return null;
  const run = getRun(currentRunId);
  if (!run || !isReviewableTerminalRun(run)) return null;
  return run;
}

export async function runGet(params: RunGetParams): Promise<RunGetResult> {
  const run = getRun(params.runId);
  if (!run) throw new GatewayMethodError('RUN_NOT_FOUND', `Run not found: ${params.runId}`);
  // The first paint must not wait for worker/source/evidence I/O. The ordinary read
  // serves the last gate check and asks for a new one; command handlers retain their guards.
  if (params.view === 'snapshot')
    return {
      run: {
        ...presentTaskDebriefHistory(withEvalRunDisplay(operatorRunView(run))),
        costAccountingRevision: readCostAccountingRevision(run, run),
      },
    };
  // The version comes before the read it labels, and after the display that is part of its row.
  await hydrateEvalRunDisplays([run]);
  const listVersion = runListVersion(run);
  const { run: view, retainedArtifactsOffline } = await presentRun(run);
  return {
    run: { ...view, costAccountingRevision: readCostAccountingRevision(run, view) },
    listVersion,
    recoveryHints: runRecoveryHints(run),
    ...(retainedArtifactsOffline ? { retainedArtifactsOffline } : {}),
  };
}

/** A search reads the served rows, which carry an eval trial's display metadata. */
function searchRuns(params: RunListParams): { runs: Run[]; totalCount: number } {
  const page = runListPage(
    getAllRuns().map((run) => servedRunListRow(run)),
    params,
  );
  return { runs: getLiveRunsByIds(page.runs.map(({ id }) => id)), totalCount: page.totalCount };
}

export async function runList(params: RunListParams): Promise<RunListResult> {
  if (params.view !== undefined && params.view !== 'full' && params.view !== 'summary') {
    throw new GatewayMethodError('INVALID_PARAMS', 'view must be "full" or "summary"');
  }
  const view = params.view ?? 'full';
  if (params.versions === true) {
    // Every live run in the store's order, ignoring filters, limit, sort and ids.
    // Summary flags still apply, over all of them.
    const live = getAllRuns();
    const summaries = attachRunListSummaries({ runs: live, totalCount: live.length }, params);
    return { ...summaries, runs: [], versions: runListVersions(live) };
  }
  if (params.ids !== undefined) {
    if (!Array.isArray(params.ids) || params.ids.some((id) => typeof id !== 'string'))
      throw new GatewayMethodError('INVALID_PARAMS', 'ids must be an array of run ids');
    // A catch-up page: filters, limit, sort and summary flags do not apply.
    const page = runListIdsPage(getLiveRunsByIds(params.ids), view);
    return {
      runs: page.runs,
      totalCount: page.runs.length,
      versions: page.versions,
      ...(view === 'summary' ? { view } : {}),
    };
  }
  // No gate-summary enrichment here on purpose: the list surface renders run
  // summaries, not decision payloads. The lazy backfill happens where decisions
  // are consumed individually (runGet/runForSlot via presentRun, and
  // decisionList) — enriching every run in a list would be wasted work.
  const result = params.search ? searchRuns(params) : listRuns(params);
  // Summaries read the full runs; the listed rows then shed the fields only a
  // single run's page renders and carry the run's evidence summary (see
  // @farmslot/protocol runs/list-trim.ts `runListRow`), derived once per run change.
  const withSummaries = attachRunListSummaries(result, params);
  return {
    ...withSummaries,
    runs: result.runs.map((run) => servedRunListRow(run, view)),
    ...(view === 'summary' ? { view } : {}),
  };
}

export function selectActiveRunForSlot(
  slotId: string,
  active: Run[],
  currentRunId?: string | null,
): Run | null {
  // Thin policy adapter over the shared selection helper. Exposed because the
  // run.forSlot RPC wants the warn-and-null UX (no throw) — the gateway must
  // keep responding even when a slot briefly carries two active runs.
  // onMissingPointer:'warn-null' (NOT 'fallback') is intentional: when the
  // slot's currentRunId pointer references a missing/wrong-slot run, falling
  // through to the slotId-only filter could substitute a different active run
  // that the UI then drives terminal subscriptions against — a brief "no run"
  // flash is preferable to the wrong run.
  const result = selectSingleActiveRunForSlot(slotId, active, {
    currentRunId,
    onAmbiguous: 'warn-null',
    onMissingPointer: 'warn-null',
    logPrefix: '[run]',
  });
  return result === SKIP_ACTIVE_RUN_SELECTION ? null : result;
}

export async function runForSlot(params: RunForSlotParams): Promise<RunForSlotResult> {
  const { runs: active } = listRuns({ active: true });
  const slot = (await loadFleetStatus(true, true)).slots.find((s) => s.slot === params.slotId);
  const boundTerminal = resolveBoundTerminalRunForSlot(slot?.currentRunId);
  if (boundTerminal) {
    return { run: (await presentRun(boundTerminal)).run };
  }
  const activeRun = selectActiveRunForSlot(params.slotId, active, slot?.currentRunId);
  if (activeRun) return { run: (await presentRun(activeRun)).run };
  // Fall back to the most-recent reviewable run that ran on this slot so an
  // idle slot still surfaces its just-completed task's recipe panel + evidence.
  // Filter to runs that actually completed enough to be reviewable (taskFile
  // present, status done/failed) — `cancelled` runs may have died before
  // producing artifacts; pre-WRITE_TASK failures have null taskFile and would
  // render an empty error state. Without these filters the fallback can
  // surface stale data from before a slot reassignment or a half-prepared
  // run currently mid-dispatch.
  const { runs: recent } = listRunsForSlotHistory(params.slotId, { limit: 5 });
  const reviewable = recent.find(
    (r) => r.taskFile != null && (r.status === 'done' || r.status === 'failed'),
  );
  if (!reviewable) return { run: null };
  return { run: (await presentRun(reviewable)).run };
}

export async function runRecipeRunsForSlot(
  params: RunRecipeRunsForSlotParams,
): Promise<RunRecipeRunsForSlotResult> {
  const { runs: active } = listRuns({ active: true });
  const slot = (await loadFleetStatus(true, true)).slots.find((s) => s.slot === params.slotId);
  const run =
    resolveBoundTerminalRunForSlot(slot?.currentRunId) ??
    selectActiveRunForSlot(params.slotId, active, slot?.currentRunId);
  if (!run) return { recipeRuns: [], selectedRecipeRunId: null };
  if (!run.artifactBundle && !run.output?.artifactBundle)
    return { recipeRuns: [], selectedRecipeRunId: null };
  const recipeRuns = await retainedRecipeRunGroups(run);
  const selectedRecipeRunId = selectedRetainedRecipeGroup(recipeRuns)?.id ?? null;
  return { recipeRuns, selectedRecipeRunId };
}

export function selectRecipeRunId(
  recipeRuns: Array<Pick<RecipeRunArtifactGroup, 'id' | 'recipeRunId' | 'artifactRoot'>>,
  liveRecipeContext: Pick<LiveRecipeContext, 'recipeRunId' | 'artifactRoot'> | null,
): string | null {
  return (
    recipeRuns.find(
      (group) => group.recipeRunId && group.recipeRunId === liveRecipeContext?.recipeRunId,
    )?.id ??
    recipeRuns.find(
      (group) => group.artifactRoot && group.artifactRoot === liveRecipeContext?.artifactRoot,
    )?.id ??
    recipeRuns[0]?.id ??
    null
  );
}

/** The task debrief kept beside this evidence, or a missing entry when it cannot be read. */
function retainedDebriefArtifact(
  run: Run,
  ref: ReturnType<typeof retainedRunBundleRef>,
  explicitPin: boolean,
): ArtifactRef | undefined {
  if (
    run.taskDebrief?.status !== 'settled' &&
    !(explicitPin && (run.taskDebrief || run.priorTaskDebriefBundles))
  )
    return undefined;
  try {
    return readTaskDebriefSidecar(run, taskDebriefEvidenceBundle(run, ref, explicitPin))?.artifact;
  } catch (error) {
    // Report the sidecar as unavailable without invalidating the recorded recipe package.
    console.warn(
      `[debrief] recorded evidence read failed for ${run.id}: ${(error as Error).message}`,
    );
    return {
      path: TASK_DIRECTORY_LAYOUT.debrief.relativePath,
      purpose: 'evidence',
      availability: 'missing',
      label: 'The retained task debrief could not be read.',
    };
  }
}

export async function runRecipeRunsForRun(
  params: RunRecipeRunsForRunParams,
): Promise<RunRecipeRunsForRunResult> {
  const run = getRun(params.runId);
  // Run-scoped mobile artifact review is anchored to an explicit run id; unlike
  // the slot-scoped helper, a missing run is caller state drift and should surface.
  if (!run) throw new GatewayMethodError('RUN_NOT_FOUND', `Run not found: ${params.runId}`);
  if (!run.taskFile) return { recipeRuns: [], selectedRecipeRunId: null };
  const noEvidence = {
    artifactPrefix: 'artifacts/',
    contractVersion: run.recordedEvidenceContractVersion ?? 0,
  };
  // A working run may show live progress before there is a retained bundle to judge.
  if (!params.decisionId && !params.bundleDigest && runEvidencePending(run)) {
    const pendingFlow =
      params.includeRecordedEvidence &&
      !params.recipeRunId &&
      !params.recordedRecipeRunId &&
      !params.evidenceSnapshotHash
        ? await readPendingRecipeFlow(run)
        : undefined;
    return {
      recipeRuns: [],
      selectedRecipeRunId: null,
      ...(pendingFlow ? { pendingFlow } : {}),
      ...(params.includeRecordedEvidence
        ? { recordedEvidence: { ...noEvidence, errors: [] } }
        : {}),
    };
  }
  const ref = retainedRunBundleRef(run, params.decisionId, params.bundleDigest);
  const enrichedRun = run;
  const recipeRuns = await retainedRecipeRunGroups(run, ref);
  const requested = params.recipeRunId
    ? recipeRuns.find((group) => group.id === params.recipeRunId)
    : undefined;
  const missingHint = Boolean(params.recipeRunId && !requested);
  const selectedRecipeRunId = requested?.id ?? selectedRetainedRecipeGroup(recipeRuns)?.id ?? null;
  const selected = recipeRuns.find((group) => group.id === selectedRecipeRunId);
  const explicitPin = Boolean(params.decisionId || params.bundleDigest);
  const recordedEvidence: RunRecipeRunsForRunResult['recordedEvidence'] =
    params.includeRecordedEvidence
      ? missingHint
        ? {
            ...noEvidence,
            failureCode: 'evidence-selection-missing' as const,
            errors: [`Recipe group is no longer available: ${params.recipeRunId}`],
          }
        : await readRunRecordedEvidence(
            enrichedRun,
            selected,
            params.decisionId
              ? { decisionId: params.decisionId, packageHash: params.evidenceSnapshotHash }
              : undefined,
            params.recordedRecipeRunId,
            ref,
          )
      : undefined;
  if (recordedEvidence) {
    const reportManifest = await retainedRunArtifactManifest(run, ref);
    const { packagePath } = recordedEvidence;
    const { links, unreadable } = await evidenceCaptureLinks(run, ref, reportManifest, packagePath);
    recordedEvidence.captureLinks = links;
    const payload = params.decisionId
      ? run.decisions.find(({ id }) => id === params.decisionId)?.payload
      : undefined;
    const sidecars = [retainedDebriefArtifact(run, ref, explicitPin), unreadable].filter(
      (artifact) => artifact !== undefined,
    );
    const pinnedOtherBundle = Boolean(
      params.bundleDigest &&
      ref?.bundleDigest &&
      run.output?.artifactBundle?.bundleDigest &&
      ref.bundleDigest !== run.output.artifactBundle.bundleDigest,
    );
    const defaultReportPath =
      run.output?.reportPath &&
      (!pinnedOtherBundle ||
        reportManifest.some((artifact) => artifact.path === run.output?.reportPath))
        ? run.output.reportPath
        : undefined;
    recordedEvidence.report = {
      reportPath: payload?.kind === 'output-review' ? payload.reportPath : defaultReportPath,
      manifestDigest: outputManifestDigest(
        reportManifest.filter((artifact) => artifact.path.startsWith('artifacts/')),
      ),
      artifactManifest: [
        ...reportManifest.filter(({ path }) => !sidecars.some((entry) => entry.path === path)),
        ...sidecars,
      ],
      artifactBundle: ref,
    };
  }
  return {
    recipeRuns,
    selectedRecipeRunId: params.decisionId ? null : selectedRecipeRunId,
    ...(recordedEvidence ? { recordedEvidence } : {}),
  };
}
