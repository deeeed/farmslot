import { buildHash, getHashParam, hashRoute } from '../../utils/url-state.js';
import type { WorkbenchTab } from '../workbench/workbench-model.js';

import { writeSlotTabParams } from './slot-view-tabs.js';

export interface SlotViewUrlState {
  slotId: string;
  runId?: string;
  contextId?: string;
  /** The tabs on screen, the focused one first. */
  shown?: readonly WorkbenchTab[];
  historyOpen?: boolean;
  historyRun?: string;
  /** The address of the slot on screen, whose panels stay as they are. */
  panels?: URLSearchParams;
}

/** What the slot's own panels keep in the address: open steps, folders and sections, and filters. */
const PANEL_PARAMS = [
  ...['panels', 'stepDetails', 'subtasks', 'treeOpen', 'changesView', 'changesClosed'],
  ...['branchFilesView', 'branchFilesClosed', 'problemSource', 'logFilter'],
  ...['commentFilter', 'commentAuthor', 'commentThread', 'diffMode'],
];

export function isSlotViewHashForSlot(slotId: string, hash: string = location.hash): boolean {
  const route = hashRoute(hash);
  return route === `slot/${slotId}` || route === `slot/${slotId}/workspace`;
}

export function slotViewHash(state: SlotViewUrlState): string {
  const params = new URLSearchParams();
  if (state.runId) params.set('runId', state.runId);
  if (state.contextId) params.set('contextId', state.contextId);
  writeSlotTabParams(params, state.shown ?? []);
  if (state.historyOpen) {
    params.set('history', '1');
    if (state.historyRun) params.set('historyRun', state.historyRun);
  }
  // Lists repeat their name, and an empty one is a choice of its own.
  for (const key of PANEL_PARAMS)
    for (const value of state.panels?.getAll(key) ?? []) params.append(key, value);
  return buildHash(`slot/${state.slotId}`, params);
}

export function getSlotViewHashParam(name: string, hash: string = location.hash): string | null {
  return getHashParam(name, hash);
}

export function requestedRunFromHash(hash?: string): string | null {
  return getSlotViewHashParam('runId', hash);
}
