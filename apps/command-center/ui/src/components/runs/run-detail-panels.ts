import { RUN_DETAIL_PANEL_DEFAULTS, type RunDetailPanelId } from '@farmslot/protocol';

import { collapsiblePanelOpen, toggleCollapsiblePanel } from '../shared/collapsible-panel.js';

export { RUN_DETAIL_PANEL_DEFAULTS, type RunDetailPanelId } from '@farmslot/protocol';

export function runDetailPanelOpen(
  id: RunDetailPanelId,
  defaultOpen = RUN_DETAIL_PANEL_DEFAULTS[id],
): boolean {
  return collapsiblePanelOpen(id, defaultOpen);
}

export function toggleRunDetailPanel(
  id: RunDetailPanelId,
  defaultOpen = RUN_DETAIL_PANEL_DEFAULTS[id],
): boolean {
  return toggleCollapsiblePanel(id, defaultOpen);
}
