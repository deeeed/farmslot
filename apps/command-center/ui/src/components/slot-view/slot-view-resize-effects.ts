import type { SlotView } from './slot-view.js';
import {
  computeSlotViewResizeValue,
  slotViewResizeCursor,
  type SlotViewResizeType,
} from './slot-view-resize-model.js';

export { type SlotViewResizeType } from './slot-view-resize-model.js';

export function startSlotViewResize(
  view: SlotView,
  type: SlotViewResizeType,
  event: MouseEvent,
): void {
  event.preventDefault();
  view._resizing = type;
  view._resizeStartX = event.clientX;
  view._resizeStartY = event.clientY;
  view._resizeStartValue = type === 'pinned' ? view._pinnedHeight : view._reviewPanelWidth;
  document.addEventListener('mousemove', view._onResizeMove);
  document.addEventListener('mouseup', view._onResizeEnd);
  document.body.style.cursor = slotViewResizeCursor(type);
  document.body.style.userSelect = 'none';
}

export function moveSlotViewResize(view: SlotView, event: MouseEvent): void {
  if (!view._resizing) return;
  const body = view.querySelector<HTMLElement>('.sv-body');
  const value = computeSlotViewResizeValue({
    type: view._resizing,
    startX: view._resizeStartX,
    startY: view._resizeStartY,
    clientX: event.clientX,
    clientY: event.clientY,
    startValue: view._resizeStartValue,
    ...(body ? { maxWidth: body.offsetWidth - 200 } : {}),
  });
  if (view._resizing === 'pinned') view._pinnedHeight = value;
  else view._reviewPanelWidth = value;
}

export function endSlotViewResize(view: SlotView): void {
  view._resizing = null;
  document.removeEventListener('mousemove', view._onResizeMove);
  document.removeEventListener('mouseup', view._onResizeEnd);
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
  view._saveLayout();
}
