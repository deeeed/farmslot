import { WORKBENCH_POSITION_VIEW, type WorkbenchPosition } from '@farmslot/protocol';

import { buildHash, getHashParam, hashRoute } from '../../utils/url-state.js';
import type { WorkbenchTab } from '../workbench/workbench-model.js';

import { SLOT_MODE_VIEW, type SlotMode } from './slot-view-mode.js';
import { writeSlotTabParams } from './slot-view-tabs.js';

export interface SlotViewUrlState {
  slotId: string;
  runId?: string;
  contextId?: string;
  /** The workbench tabs on screen, the focused one first. */
  shown?: readonly WorkbenchTab[];
  workbench?: WorkbenchPosition | '';
  layout?: SlotMode | '';
  historyOpen?: boolean;
  historyRun?: string;
}

export function isSlotViewHashForSlot(slotId: string, hash: string = location.hash): boolean {
  const route = hashRoute(hash);
  return route === `slot/${slotId}` || route === `slot/${slotId}/workspace`;
}

export function slotViewHash(state: SlotViewUrlState): string {
  const params = new URLSearchParams();
  if (state.runId) params.set('runId', state.runId);
  if (state.contextId) params.set('contextId', state.contextId);
  SLOT_MODE_VIEW.write(params, state.layout ?? '');
  WORKBENCH_POSITION_VIEW.write(params, state.workbench ?? '');
  writeSlotTabParams(params, state.shown ?? []);
  if (state.historyOpen) {
    params.set('history', '1');
    if (state.historyRun) params.set('historyRun', state.historyRun);
  }
  return buildHash(`slot/${state.slotId}`, params);
}

export function getSlotViewHashParam(name: string, hash: string = location.hash): string | null {
  return getHashParam(name, hash);
}

export function requestedRunFromHash(hash?: string): string | null {
  return getSlotViewHashParam('runId', hash);
}
