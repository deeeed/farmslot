import {
  Events,
  Methods,
  type RecipeRerunParams,
  type Run,
  type ScriptActionResult,
} from '@farmslot/protocol';

import { gateway } from '../../../gateway-client.js';
import type { PriorFamilyProofReplayOptions } from '../../progress-tracker/acceptance-panel-helpers.js';
import {
  RECIPE_RERUN_START_TIMEOUT_MS,
  type RecipeCompleteDetail,
} from '../../workspace/recipe-output-panel.js';

import { handleRecipeRunArtifacts } from './recipe-controller.js';
import type { RunDetailHost } from './types.js';

export interface PriorRecipeReplayState {
  runId: string;
  running: boolean;
  requestId?: string;
  error: string | null;
}

export function resetPriorRecipeReplay(host: RunDetailHost): void {
  host._priorRecipeReplayUnsub?.();
  host._priorRecipeReplayUnsub = undefined;
  host._priorRecipeReplay = null;
}

function replaySlotUnavailableReason(host: RunDetailHost, run: Run): string | undefined {
  if (!run.slotId) return 'No slot is attached to this run for live recipe replay.';
  const slotStatus = host._fleetSlots.find((slot) => slot.slot === run.slotId);
  if (!slotStatus) return undefined;
  if (slotStatus.agent === 'working') {
    return 'Slot has a live worker — wait until it finishes before replaying the recipe.';
  }
  if (slotStatus.currentRunId && slotStatus.currentRunId !== run.id) {
    return 'Slot is currently bound to another run.';
  }
  return undefined;
}

export function buildPriorRecipeReplayOptions(
  host: RunDetailHost,
  run: Run,
): PriorFamilyProofReplayOptions | undefined {
  const prior = host.priorFamilyProof;
  if (!prior?.hasRecipe) return undefined;
  const replayState = host._priorRecipeReplay?.runId === run.id ? host._priorRecipeReplay : null;
  const disabledReason = replaySlotUnavailableReason(host, run);
  return {
    running: Boolean(replayState?.running),
    error: replayState?.error ?? null,
    disabled: Boolean(disabledReason || host._actionsBlocked()),
    ...(disabledReason ? { disabledReason } : {}),
    onReplay: (sourceRunId) => void triggerPriorRecipeReplay(host, run, sourceRunId),
  };
}

export async function triggerPriorRecipeReplay(
  host: RunDetailHost,
  run: Run,
  sourceRunId: string,
): Promise<void> {
  if (!run.slotId || host._actionsBlocked()) return;
  if (host._priorRecipeReplay?.runId === run.id && host._priorRecipeReplay.running) return;
  if (gateway.connectionState !== 'connected') {
    host._priorRecipeReplay = {
      runId: run.id,
      running: false,
      error: 'Gateway is not connected.',
    };
    return;
  }

  host._priorRecipeReplayUnsub?.();
  host._priorRecipeReplayUnsub = undefined;

  const isCurrent = host._captureView(run.id);
  let activeRequestId: string | null = null;
  const bufferedCompletes: RecipeCompleteDetail[] = [];

  const handleComplete = (detail: RecipeCompleteDetail) => {
    if (!isCurrent()) return;
    if (activeRequestId === null) {
      bufferedCompletes.push(detail);
      return;
    }
    if (detail.requestId !== activeRequestId) return;
    host._priorRecipeReplayUnsub?.();
    host._priorRecipeReplayUnsub = undefined;
    if (detail.exitCode === 0 && !detail.error) {
      host._priorRecipeReplay = {
        runId: run.id,
        running: false,
        requestId: detail.requestId,
        error: null,
      };
      const currentRun = host.run?.id === run.id ? host.run : run;
      handleRecipeRunArtifacts(host, currentRun, detail);
      void host.progressQuery.retry();
      void host.detailQuery.retry();
      return;
    }
    host._priorRecipeReplay = {
      runId: run.id,
      running: false,
      requestId: detail.requestId,
      error: detail.error ?? `Recipe replay exited with code ${detail.exitCode}.`,
    };
  };

  host._priorRecipeReplayUnsub = gateway.subscribe(Events.SCRIPT_COMPLETE, (payload: unknown) => {
    handleComplete(payload as RecipeCompleteDetail);
  });
  host._priorRecipeReplay = { runId: run.id, running: true, error: null };

  const params: RecipeRerunParams = {
    runId: run.id,
    slotId: run.slotId,
    sourceRunId,
  };
  try {
    const result = (await gateway.request(
      Methods.RECIPE_RERUN,
      params,
      RECIPE_RERUN_START_TIMEOUT_MS,
    )) as ScriptActionResult;
    if (!isCurrent()) return;
    activeRequestId = result.requestId;
    host._priorRecipeReplay = {
      runId: run.id,
      running: true,
      requestId: result.requestId,
      error: null,
    };
    for (const detail of bufferedCompletes) handleComplete(detail);
  } catch (error) {
    host._priorRecipeReplayUnsub?.();
    host._priorRecipeReplayUnsub = undefined;
    if (!isCurrent()) return;
    host._priorRecipeReplay = {
      runId: run.id,
      running: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
