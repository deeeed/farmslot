import { viewRouteFromLink } from '@farmslot/protocol/surfaces/view-links';

import { withoutShellViewState } from '../../utils/sidebar-view-state.js';
import { samePageHash } from '../chat/chat-drop-link.js';
import {
  isRunDetailHashForRun,
  selectedStepNameFromRunDetailHash,
} from '../runs/run-detail-url-state.js';
import type { WorkbenchTab } from '../workbench/workbench-model.js';

import { slotItem, slotTabsFromParams, writeSlotTabParams } from './slot-view-tabs.js';

/**
 * The tabs a link in this slot's chat names: one to this slot, or to a step of the run it shows.
 * Empty for every other link, and for one that also names what no tab shows: it goes where it says.
 */
export function slotLinkTabs(
  href: string,
  slot: { slotId: string; runId?: string },
  pageUrl = location.href,
): WorkbenchTab[] {
  const hash = viewRouteFromLink(href) ?? samePageHash(href, pageUrl);
  const [route = '', query = ''] = hash.replace(/^#/, '').split('?');
  // The shell added its own state to the link before the click got here.
  const params = withoutShellViewState(new URLSearchParams(query));
  if (slot.runId && isRunDetailHashForRun(slot.runId, hash)) {
    const step = selectedStepNameFromRunDetailHash(hash);
    return step && params.size === 1 ? [slotItem('run-step', step)] : [];
  }
  if (route !== `slot/${slot.slotId}`) return [];
  if (params.get('runId') === slot.runId) params.delete('runId');
  // Links from when Slot View had a second layout: what they open is the same.
  params.delete('workbench');
  params.delete('layout');
  const tabs = slotTabsFromParams(params);
  const named = new URLSearchParams();
  writeSlotTabParams(named, tabs);
  params.sort();
  named.sort();
  return params.toString() === named.toString() ? tabs : [];
}
