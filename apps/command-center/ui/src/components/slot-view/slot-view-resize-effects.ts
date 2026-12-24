import type { SlotView } from './slot-view.js';
import { pinnedFolderHeight } from './slot-view-resize-model.js';

export function startSlotViewResize(view: SlotView, event: MouseEvent): void {
  event.preventDefault();
  view._resizing = true;
  view._resizeStartY = event.clientY;
  view._resizeStartValue = view._pinnedHeight;
  document.addEventListener('mousemove', view._onResizeMove);
  document.addEventListener('mouseup', view._onResizeEnd);
  document.body.style.cursor = 'row-resize';
  document.body.style.userSelect = 'none';
}

export function moveSlotViewResize(view: SlotView, event: MouseEvent): void {
  if (!view._resizing) return;
  view._pinnedHeight = pinnedFolderHeight(
    view._resizeStartValue,
    view._resizeStartY,
    event.clientY,
  );
}

export function endSlotViewResize(view: SlotView): void {
  view._resizing = false;
  document.removeEventListener('mousemove', view._onResizeMove);
  document.removeEventListener('mouseup', view._onResizeEnd);
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
  view._saveLayout();
}
