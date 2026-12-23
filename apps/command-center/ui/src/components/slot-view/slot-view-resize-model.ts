/** The recipe drawer's width, and the pinned folder's height in Changes. */
export type SlotViewResizeType = 'pinned' | 'review';

export function slotViewResizeCursor(type: SlotViewResizeType): 'col-resize' | 'row-resize' {
  return type === 'review' ? 'col-resize' : 'row-resize';
}

export function computeSlotViewResizeValue(params: {
  type: SlotViewResizeType;
  startX: number;
  startY: number;
  clientX: number;
  clientY: number;
  startValue: number;
  maxWidth?: number;
}): number {
  const { type, startX, startY, clientX, clientY, startValue } = params;
  if (type === 'review') {
    const maxWidth = params.maxWidth ?? 1200;
    return Math.max(300, Math.min(maxWidth, startValue + startX - clientX));
  }
  return Math.max(60, Math.min(500, startValue + clientY - startY));
}
