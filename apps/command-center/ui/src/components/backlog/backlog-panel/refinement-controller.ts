import type {
  BacklogItem,
  BacklogRefinementSessionGetResult,
  BacklogRefineResult,
  SafetyTier,
} from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../../gateway-client.js';
import { buildHash, navigateHash, parseHashRoute } from '../../../utils/url-state.js';
import { readStored } from '../../shared/read-current.js';
import {
  openRefinementSession,
  refinementResultMessage,
  refineTransportParam,
} from '../../shared/refinement-session.js';
import { encodeWorkerRouteParam } from '../../terminal/split-view-model.js';

import { getSelectedItem } from './query-selectors.js';
import { refreshItemAfterRefinement } from './spec-controller.js';
import {
  BACKLOG_ITEM_PARAM,
  BACKLOG_MODE_PARAM,
  BACKLOG_RUNNER_PICKER_PARAM,
  type BacklogPanelHost,
} from './types.js';
import { writeUrlState } from './url-state.js';

export function navigateToWorkerTerminal(worker: BacklogRefineResult['tmuxWorker']): void {
  if (!worker) return;
  const { params } = parseHashRoute();
  params.delete(BACKLOG_ITEM_PARAM);
  params.delete(BACKLOG_MODE_PARAM);
  params.delete(BACKLOG_RUNNER_PICKER_PARAM);
  params.set('worker', encodeWorkerRouteParam(worker));
  navigateHash(buildHash('terminal', params));
}

export async function loadRefinementSessionStatus(
  host: BacklogPanelHost,
  item: BacklogItem,
): Promise<void> {
  if (host._refinementSessionLoading === item.id) return;
  host._refinementSessionLoading = item.id;
  try {
    const applyStored = (result: BacklogRefinementSessionGetResult) => {
      if (getSelectedItem(host)?.id !== item.id) return;
      host._existingRefinementSession = result;
    };
    applyStored(
      await readStored<BacklogRefinementSessionGetResult>(
        resourceQuery<BacklogRefinementSessionGetResult>(Methods.BACKLOG_REFINEMENT_SESSION_GET, {
          itemId: item.id,
        }),
        applyStored,
      ),
    );
  } catch (err) {
    host._error = (err as Error).message;
  } finally {
    if (host._refinementSessionLoading === item.id) host._refinementSessionLoading = '';
  }
}

export function setRunnerPickerOpen(host: BacklogPanelHost, open: boolean): void {
  host._runnerPickerOpen = open;
  const selected = getSelectedItem(host);
  if (open && selected) void loadRefinementSessionStatus(host, selected);
  if (!open) {
    host._refinementSessionLoading = '';
    host._existingRefinementSession = null;
    host._refineSafetyCustom = false;
    host._refineTransport = '';
  }
  writeUrlState(host);
}

export async function refineSelected(host: BacklogPanelHost, launch: boolean): Promise<void> {
  const selected = getSelectedItem(host);
  if (!selected) return;
  host._busy = launch ? 'refine-launch' : 'refine';
  host._error = '';
  host._message = '';
  try {
    host._backlogQuery.requireReady();
    const selection = host._refinementPicker.toSelection();
    const result = await gateway.request<BacklogRefineResult>(Methods.BACKLOG_REFINE, {
      itemId: selected.id,
      launch,
      runner: selection.runner,
      model: selection.model ?? undefined,
      effort: selection.effort ?? undefined,
      ...(host._refineCommand.trim() ? { runnerCommand: host._refineCommand.trim() } : {}),
      ...(host._refineSafetyTier ? { safetyTier: host._refineSafetyTier as SafetyTier } : {}),
      ...refineTransportParam(host),
    });
    host._message = refinementResultMessage(result, launch);
    await refreshItemAfterRefinement(host, result.item);
    if (launch) setRunnerPickerOpen(host, false);
    if (launch) openRefinementSession(result, navigateToWorkerTerminal);
  } catch (err) {
    host._error = (err as Error).message;
  } finally {
    host._busy = '';
  }
}

export async function continueExistingRefinementSession(host: BacklogPanelHost): Promise<void> {
  const session = host._existingRefinementSession;
  if (!session?.exists) return;
  if (openRefinementSession(session, navigateToWorkerTerminal)) {
    setRunnerPickerOpen(host, false);
    host._message =
      session.transport === 'native'
        ? 'Refinement chat reopened'
        : `Refinement terminal reopened: ${session.attachCommand}`;
    return;
  }
  await refineSelected(host, true);
}
