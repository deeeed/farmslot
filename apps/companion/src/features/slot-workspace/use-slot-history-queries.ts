import { useMemo, useRef } from 'react';

import {
  extractRunArtifactManifest,
  Methods,
  type RunGetResult,
  type RunRecipeRunsForRunResult,
  type SlotRunHistoryEntry,
} from '@farmslot/protocol';
import {
  type ResourceQuery,
  resourceQuery,
  type ResourceQueryState,
} from '@farmslot/protocol/client-cache';

import { useResourceQueries, useResourceQuery } from '../../hooks/useResourceQuery';
import {
  artifactsForRecipeRun,
  artifactUrlForEntry,
  groupVisualArtifactPairs,
} from '../../lib/artifact-url';
import {
  selectSlotCompareTarget,
  selectSlotRecipeArtifactsForPreviewScope,
} from '../../lib/slot-workspace';

import type {
  HistoryRecipeEvidenceSummary,
  HistoryRunVisualEvidenceSummary,
} from './slot-workspace-model';

const emptyHistoryRecipeQueries: readonly ResourceQuery<RunRecipeRunsForRunResult>[] = [];
const emptyHistoryRunQueries: readonly ResourceQuery<RunGetResult>[] = [];

/**
 * Focus-gated resource query hook that retains the last verified snapshot per authority scope
 * while blurred (or during a transient loading frame on refocus) so pushing Full Run or Gate
 * Review pauses live queries without unmounting or flashing embedded Chat.
 */
export function useFocusedRetainedQuery<T>(
  query: ResourceQuery<T> | undefined,
  focused: boolean,
  authorityScope: string,
): ResourceQueryState<T> {
  const retainedRef = useRef<{
    scope: string;
    id?: string;
    state?: ResourceQueryState<T>;
  }>({ scope: authorityScope });
  if (retainedRef.current.scope !== authorityScope) {
    retainedRef.current = { scope: authorityScope };
  }
  const liveObservation = useResourceQuery(focused ? query : undefined);
  const keepRetained =
    query !== undefined &&
    retainedRef.current.id === query.id &&
    retainedRef.current.state?.data !== undefined &&
    (!focused || (liveObservation.data === undefined && liveObservation.status === 'loading'));
  if (focused && query && !keepRetained) {
    retainedRef.current = { scope: authorityScope, id: query.id, state: liveObservation };
  }
  return keepRetained ? retainedRef.current.state! : liveObservation;
}

export interface UseSlotHistoryEvidenceQueriesOptions {
  enabled: boolean;
  slotHistory: readonly SlotRunHistoryEntry[];
  workspaceRunId: string | null;
  gatewayUrl: string;
}

/**
 * Lazily subscribes to the up-to-10 historical run and recipe-run queries for the Slot inspector's
 * History section only when `enabled` (focused + inspector open on the `slot-controls` tab).
 */
export function useSlotHistoryEvidenceQueries({
  enabled,
  slotHistory,
  workspaceRunId,
  gatewayUrl,
}: UseSlotHistoryEvidenceQueriesOptions) {
  const historyRecipeRunIds = useMemo(
    () =>
      enabled
        ? slotHistory
            .filter((entry) => entry.runId !== workspaceRunId)
            .slice(0, 5)
            .map((entry) => entry.runId)
        : [],
    [enabled, slotHistory, workspaceRunId],
  );
  const historyRecipeQueries = useMemo(
    () =>
      enabled
        ? historyRecipeRunIds.map((runId) =>
            resourceQuery<RunRecipeRunsForRunResult>(Methods.RUN_RECIPE_RUNS_FOR_RUN, { runId }),
          )
        : emptyHistoryRecipeQueries,
    [enabled, historyRecipeRunIds],
  );
  const historyRunQueries = useMemo(
    () =>
      enabled
        ? historyRecipeRunIds.map((runId) =>
            resourceQuery<RunGetResult>(Methods.RUN_GET, { runId }),
          )
        : emptyHistoryRunQueries,
    [enabled, historyRecipeRunIds],
  );
  const historyRecipes = useResourceQueries(historyRecipeQueries);
  const historyRuns = useResourceQueries(historyRunQueries);
  const historyRecipeEvidence = useMemo(
    () =>
      Object.fromEntries(
        historyRecipeRunIds.flatMap((runId, index) => {
          const recipeRuns = historyRecipes[index]?.data?.recipeRuns;
          if (!recipeRuns) return [];
          const target = selectSlotCompareTarget({
            runArtifacts: [],
            recipeRuns,
            selectedRecipeRunId: null,
          });
          const summary: HistoryRecipeEvidenceSummary = {
            artifactCount: recipeRuns.reduce(
              (sum, group) => sum + artifactsForRecipeRun(group).length,
              0,
            ),
            pairCount: target?.pairCount ?? 0,
            recipeRunId: target?.recipeRunId ?? null,
            artifactPath: target?.artifactPath ?? null,
            primaryPair:
              groupVisualArtifactPairs(
                selectSlotRecipeArtifactsForPreviewScope(recipeRuns, null),
                (artifact) => artifactUrlForEntry(gatewayUrl, runId, artifact),
              ).pairs[0] ?? null,
          };
          return [[runId, summary]];
        }),
      ),
    [gatewayUrl, historyRecipeRunIds, historyRecipes],
  );
  const historyRunVisualEvidence = useMemo(
    () =>
      Object.fromEntries(
        historyRecipeRunIds.flatMap((runId, index) => {
          const run = historyRuns[index]?.data?.run;
          if (!run) return [];
          const pairs = groupVisualArtifactPairs(extractRunArtifactManifest(run), (artifact) =>
            artifactUrlForEntry(gatewayUrl, runId, artifact),
          ).pairs;
          const summary: HistoryRunVisualEvidenceSummary = {
            pairCount: pairs.length,
            primaryPair: pairs[0] ?? null,
          };
          return [[runId, summary]];
        }),
      ),
    [gatewayUrl, historyRecipeRunIds, historyRuns],
  );

  return {
    historyRecipeRunIds,
    historyRecipeQueries,
    historyRunQueries,
    historyRecipes,
    historyRuns,
    historyRecipeEvidence,
    historyRunVisualEvidence,
  };
}
