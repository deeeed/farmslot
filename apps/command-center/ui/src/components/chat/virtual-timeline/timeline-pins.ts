import type { RowHeights } from './row-heights.js';

/** A selection over more rows than this copies only what is mounted. */
const MAX_SELECTED_ROWS = 200;
/** Rows kept for edited cards and opened disclosures; the oldest gives way. */
const MAX_TOUCHED_ROWS = 40;

export const ROW_KEY_ATTRIBUTE = 'data-row-key';

function rowKeyOf(node: Node | null | undefined): string | undefined {
  const element = node instanceof Element ? node : node?.parentElement;
  return element?.closest(`[${ROW_KEY_ATTRIBUTE}]`)?.getAttribute(ROW_KEY_ATTRIBUTE) ?? undefined;
}

/** The selection's two ends inside `root`; a shadow root's own nodes need the composed range. */
function selectionEnds(root: Node): [Node | null, Node | null] | undefined {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed) return undefined;
  if (root instanceof ShadowRoot && typeof selection.getComposedRanges === 'function') {
    const [range] = selection.getComposedRanges({ shadowRoots: [root] });
    return range ? [range.startContainer, range.endContainer] : undefined;
  }
  return [selection.anchorNode, selection.focusNode];
}

/**
 * Rows that stay mounted wherever the reader scrolls, because unmounting would lose something:
 * the focused control, selected text, a half-answered card or a disclosure opened by hand.
 */
export class TimelinePins {
  private readonly touched = new Set<string>();

  /** Call for `input`, `change`, `click` and `toggle` events inside the rows. */
  touch(event: Event): void {
    const { target } = event;
    if (!(target instanceof Element)) return;
    const key = rowKeyOf(target);
    if (!key) return;
    if (event.type === 'toggle') {
      // The view itself remembers which activity groups are open.
      if (!(target instanceof HTMLDetailsElement) || target.matches('.activity-group')) return;
      const row = target.closest(`[${ROW_KEY_ATTRIBUTE}]`);
      if (!target.open && !row?.querySelector('details[open]:not(.activity-group)')) {
        this.touched.delete(key);
        return;
      }
    } else if (event.type === 'click' && !target.closest('native-interactive-card')) return;
    this.touched.delete(key);
    this.touched.add(key);
    const [oldest] = this.touched;
    if (this.touched.size > MAX_TOUCHED_ROWS && oldest) this.touched.delete(oldest);
  }

  clear(): void {
    this.touched.clear();
  }

  indexes(container: Element | null, heights: RowHeights): number[] {
    const keys = [...this.touched];
    const selected: number[] = [];
    if (container) {
      const root = container.getRootNode();
      const focused =
        root instanceof Document || root instanceof ShadowRoot ? root.activeElement : null;
      const key = container.contains(focused) ? rowKeyOf(focused) : undefined;
      if (key) keys.push(key);
      const ends = selectionEnds(root)?.map((node) => {
        const end = container.contains(node) ? rowKeyOf(node) : undefined;
        return end === undefined ? undefined : heights.indexOf(end);
      });
      const known = ends?.filter((index) => index !== undefined) ?? [];
      if (known.length) {
        const from = Math.min(...known);
        const to = Math.min(Math.max(...known), from + MAX_SELECTED_ROWS);
        for (let index = from; index <= to; index += 1) selected.push(index);
      }
    }
    return [...keys.flatMap((key) => heights.indexOf(key) ?? []), ...selected];
  }
}
