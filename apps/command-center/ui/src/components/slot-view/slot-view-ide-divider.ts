import { html } from 'lit';

import type { SlotLayout } from './slot-view-ide.js';
import { clampIdeSize, IDE_SIZES, type IdeSize, ideSizeForKey } from './slot-view-ide-model.js';

const LABELS: Record<IdeSize, string> = {
  sidebar: 'Resize the sidebar',
  left: 'Resize the chat panel',
  right: 'Resize the chat panel',
  bottom: 'Resize the panel',
  streams: 'Resize the streams',
  split: 'Resize the two editors',
};

/** Where a drag began: the pointer, and the size on screen, which can be less than the saved one. */
interface DragStart {
  at: number;
  size: number;
  unit: number;
}

const starts = new WeakMap<Element, DragStart>();

function startOf(name: IdeSize, divider: Element, grow: 1 | -1, event: PointerEvent): DragStart {
  // The chat follows its divider in the page wherever it is docked, so it never mounts again.
  const after = grow === -1 || name === 'left';
  const sized = after ? divider.nextElementSibling : divider.previousElementSibling;
  const box = sized?.getBoundingClientRect();
  const row = divider.parentElement?.getBoundingClientRect().width ?? 0;
  if (name === 'bottom') {
    // Everything below the divider: the panel, with the chat under its tabs when it is docked there.
    const floor = divider.closest('.sv-ide')?.getBoundingClientRect().bottom ?? 0;
    const top = divider.getBoundingClientRect().bottom;
    return { at: event.clientY, size: floor - top, unit: 1 };
  }
  const width = box?.width ?? 0;
  if (name !== 'split' || !(row > 0)) return { at: event.clientX, size: width, unit: 1 };
  return { at: event.clientX, size: (width / row) * 100, unit: 100 / row };
}

/** A divider on the edge of what it sizes: the right edge with `grow` 1, left or top with -1. */
export function renderIdeDivider(layout: SlotLayout, name: IdeSize, grow: 1 | -1) {
  const size = layout.size(name);
  const end = (event: PointerEvent) => {
    const { currentTarget } = event;
    if (!(currentTarget instanceof Element) || !starts.delete(currentTarget)) return;
    layout.resize(name, layout.size(name), true);
  };
  return html`<div
    class="sv-divider"
    data-size=${name}
    data-testid="slot-divider-${name}"
    role="separator"
    tabindex="0"
    aria-orientation=${name === 'bottom' ? 'horizontal' : 'vertical'}
    aria-label="${LABELS[name]} (arrow keys; double-click resets)"
    title="Drag to resize, double-click to reset"
    aria-valuemin=${IDE_SIZES[name].min}
    aria-valuemax=${IDE_SIZES[name].max}
    aria-valuenow=${size}
    @pointerdown=${(event: PointerEvent) => {
      const { currentTarget } = event;
      if (event.button !== 0 || !(currentTarget instanceof HTMLElement)) return;
      event.preventDefault();
      // preventDefault also blocks focus; the arrow keys resize after a click.
      currentTarget.focus({ preventScroll: true });
      currentTarget.setPointerCapture(event.pointerId);
      starts.set(currentTarget, startOf(name, currentTarget, grow, event));
    }}
    @pointermove=${(event: PointerEvent) => {
      const start = event.currentTarget instanceof Element && starts.get(event.currentTarget);
      if (!start) return;
      const moved = (name === 'bottom' ? event.clientY : event.clientX) - start.at;
      layout.resize(name, clampIdeSize(name, start.size + moved * grow * start.unit), false);
    }}
    @pointerup=${end}
    @lostpointercapture=${end}
    @dblclick=${() => layout.resize(name, IDE_SIZES[name].initial, true)}
    @keydown=${(event: KeyboardEvent) => {
      const next = ideSizeForKey(name, size, event.key, grow);
      if (next === undefined) return;
      event.preventDefault();
      layout.resize(name, next, true);
    }}
  ></div>`;
}
