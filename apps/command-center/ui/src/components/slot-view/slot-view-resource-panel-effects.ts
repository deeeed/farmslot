import type { SlotView } from './slot-view.js';
import { setSlotViewPanelOpen } from './slot-view-panel-state.js';

export function closeSlotViewResourcePanel(view: SlotView): void {
  setSlotViewPanelOpen(view, 'resource', false);
  view._activeResourceId = '';
}

export function toggleSlotViewResourcePanel(view: SlotView): void {
  setSlotViewPanelOpen(view, 'resource', !view._resourcePanelOpen);
}

export function openSlotViewResourcePanelResource(view: SlotView, resourceId: string): void {
  setSlotViewPanelOpen(view, 'resource', true);
  view._activeResourceId = resourceId;
  view._ensureResourcePanelSelection(resourceId);
}
