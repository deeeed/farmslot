import { html } from 'lit';

import {
  clampWorkbenchShare,
  MAX_WORKBENCH_SHARE,
  MIN_WORKBENCH_SHARE,
} from '../../utils/workbench-prefs-storage.js';

/** Keyboard step of a divider, as a share of the space it divides. */
const DIVIDER_STEP = 0.05;

/** What a divider divides: the workbench beside or above the main column, or its two panes. */
export type DividerKind = 'side' | 'top' | 'split';

/** Arrows move the divider, Home and End go to the limits, Enter splits evenly. */
export function nextShareForKey(kind: DividerKind, share: number, key: string): number | null {
  // The workbench is right of a side divider, and above the other two.
  const grow = kind === 'side' ? 'ArrowLeft' : 'ArrowDown';
  const shrink = kind === 'side' ? 'ArrowRight' : 'ArrowUp';
  if (key === grow) return clampWorkbenchShare(share + DIVIDER_STEP);
  if (key === shrink) return clampWorkbenchShare(share - DIVIDER_STEP);
  if (key === 'Home') return MIN_WORKBENCH_SHARE;
  if (key === 'End') return MAX_WORKBENCH_SHARE;
  return key === 'Enter' ? 0.5 : null;
}

export function shareFromPointer(
  kind: DividerKind,
  pointer: { clientX: number; clientY: number },
  area: { left: number; top: number; width: number; height: number },
): number {
  const size = kind === 'side' ? area.width : area.height;
  if (!(size > 0)) return 0.5;
  return clampWorkbenchShare(
    kind === 'side'
      ? (area.left + area.width - pointer.clientX) / size
      : (pointer.clientY - area.top) / size,
  );
}

const LABELS: Record<DividerKind, string> = {
  side: 'Resize the workbench',
  top: 'Resize the workbench',
  split: 'Resize the two panes',
};

export function renderWorkbenchDivider(options: {
  kind: DividerKind;
  share: number;
  dragging: boolean;
  /** Something covers the panes, so the divider takes no key. */
  inert: boolean;
  drag(active: boolean): void;
  /** Follows the pointer; `commit` ends the change. */
  move(share: number): void;
  commit(share: number): void;
}) {
  const { kind, share } = options;
  const end = () => {
    if (!options.dragging) return;
    options.drag(false);
    options.commit(share);
  };
  return html`<div
    class="wb-divider ${options.dragging ? 'dragging' : ''}"
    data-testid="workbench-divider-${kind}"
    data-kind=${kind}
    role="separator"
    ?inert=${options.inert}
    tabindex="0"
    aria-orientation=${kind === 'side' ? 'vertical' : 'horizontal'}
    aria-label="${LABELS[kind]} (arrow keys; double-click splits evenly)"
    title="Drag to resize, double-click to split evenly"
    aria-valuemin=${Math.round(MIN_WORKBENCH_SHARE * 100)}
    aria-valuemax=${Math.round(MAX_WORKBENCH_SHARE * 100)}
    aria-valuenow=${Math.round(share * 100)}
    @pointerdown=${(event: PointerEvent) => {
      const divider = event.currentTarget;
      if (event.button !== 0 || !(divider instanceof HTMLElement)) return;
      event.preventDefault();
      // preventDefault also blocks focus; the arrow keys resize after a click.
      divider.focus({ preventScroll: true });
      divider.setPointerCapture(event.pointerId);
      options.drag(true);
    }}
    @pointermove=${(event: PointerEvent) => {
      if (!options.dragging || !(event.currentTarget instanceof HTMLElement)) return;
      const area = event.currentTarget.parentElement?.getBoundingClientRect();
      if (area) options.move(shareFromPointer(kind, event, area));
    }}
    @pointerup=${end}
    @lostpointercapture=${end}
    @dblclick=${() => options.commit(0.5)}
    @keydown=${(event: KeyboardEvent) => {
      const next = nextShareForKey(kind, share, event.key);
      if (next === null) return;
      event.preventDefault();
      options.commit(next);
    }}
  ></div>`;
}
