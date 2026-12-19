import { reorderPinnedWorkspaces } from '../../utils/pinned-slots-edit.js';

/** Moves `fromKey` before or after `toKey` within the visible order; null when nothing moves. */
export function movePinnedNavKey(
  keys: readonly string[],
  fromKey: string,
  toKey: string,
  after: boolean,
): string[] | null {
  if (fromKey === toKey || !keys.includes(fromKey) || !keys.includes(toKey)) return null;
  const rest = keys.filter((key) => key !== fromKey);
  const next = [...rest];
  next.splice(rest.indexOf(toKey) + (after ? 1 : 0), 0, fromKey);
  return next.every((key, index) => key === keys[index]) ? null : next;
}

/** Key of the card being dragged; one sidebar drag runs at a time. */
let dragging: string | null = null;

function pinItem(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>('[data-pin-key]') : null;
}

function clearDropIndicator(container: Element): void {
  for (const item of container.querySelectorAll('[data-drop]')) item.removeAttribute('data-drop');
}

function dropsAfter(item: HTMLElement, event: DragEvent): boolean {
  const box = item.getBoundingClientRect();
  return event.clientY > box.top + box.height / 2;
}

/**
 * Drag-and-drop and Alt+Arrow reorder for the pinned sidebar. `keys` is the visible order; the new
 * order goes to storage, whose change event re-renders the list.
 */
function pinnedReorderHandlers(keys: readonly string[]) {
  const commit = (fromKey: string, toKey: string, after: boolean): boolean => {
    let moved = false;
    reorderPinnedWorkspaces(keys, (current) => {
      const next = movePinnedNavKey(current, fromKey, toKey, after);
      moved = Boolean(next);
      return next;
    });
    return moved;
  };
  return {
    dragstart(event: DragEvent) {
      const item = pinItem(event.target);
      if (!item || keys.length < 2) return;
      dragging = item.dataset.pinKey ?? null;
      event.dataTransfer?.setData('text/plain', dragging ?? '');
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
      item.setAttribute('data-dragging', '');
    },
    dragover(event: DragEvent) {
      const item = pinItem(event.target);
      if (!dragging) return;
      const container = event.currentTarget as Element;
      // Gaps between cards are not drop targets, so they show no insertion line.
      if (!item) return clearDropIndicator(container);
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      const edge =
        item.dataset.pinKey === dragging ? null : dropsAfter(item, event) ? 'after' : 'before';
      if (item.getAttribute('data-drop') === edge) return;
      clearDropIndicator(container);
      if (edge) item.setAttribute('data-drop', edge);
    },
    drop(event: DragEvent) {
      const item = pinItem(event.target);
      const fromKey = dragging;
      if (!fromKey || !item?.dataset.pinKey) return;
      event.preventDefault();
      commit(fromKey, item.dataset.pinKey, dropsAfter(item, event));
    },
    dragend(event: DragEvent) {
      dragging = null;
      const container = event.currentTarget as Element;
      clearDropIndicator(container);
      for (const item of container.querySelectorAll('[data-dragging]')) {
        item.removeAttribute('data-dragging');
      }
    },
    keydown(event: KeyboardEvent) {
      if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
      const key = pinItem(event.target)?.dataset.pinKey;
      const index = key ? keys.indexOf(key) : -1;
      const toKey = keys[index + (event.key === 'ArrowUp' ? -1 : 1)];
      if (!key || index < 0 || !toKey) return;
      event.preventDefault();
      if (!commit(key, toKey, event.key === 'ArrowDown')) return;
      // The list re-renders from storage; keep focus on the moved card's link.
      const container = event.currentTarget as Element;
      requestAnimationFrame(() =>
        container
          .querySelector<HTMLElement>(`[data-pin-key="${CSS.escape(key)}"] .fa-active-run`)
          ?.focus(),
      );
    },
  };
}

/** Routes one pinned-list event (drag lifecycle or keydown) to its reorder handler. */
export function handlePinnedReorderEvent(event: Event, keys: readonly string[]): void {
  const handlers = pinnedReorderHandlers(keys);
  if (event instanceof KeyboardEvent) return handlers.keydown(event);
  if (!(event instanceof DragEvent)) return;
  switch (event.type) {
    case 'dragstart':
      return handlers.dragstart(event);
    case 'dragover':
      return handlers.dragover(event);
    case 'drop':
      return handlers.drop(event);
    case 'dragend':
      return handlers.dragend(event);
  }
}
