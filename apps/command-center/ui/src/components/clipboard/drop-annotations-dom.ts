import {
  type DropNote,
  type DropNoteAnchor,
  dropNoteQuote,
  type DropNoteRegion,
} from '@farmslot/protocol';

import { regionFromGesture } from './drop-annotations-model.js';

/** A `+` beside a block, or `Add note` beside a selection, at a spot in the markdown wrapper. */
export interface DropNoteTrigger {
  top: number;
  left: number;
  label: string;
  anchor: DropNoteAnchor;
}

/** The top-level block of rendered markdown that holds `node`, and its index. */
function blockOf(node: Node | null): { block: Element; index: number } | undefined {
  let element = node instanceof Element ? node : node?.parentElement;
  while (element?.parentElement && !element.parentElement.classList.contains('md-doc-rendered'))
    element = element.parentElement;
  const doc = element?.parentElement;
  if (!element || !doc?.classList.contains('md-doc-rendered')) return undefined;
  return { block: element, index: [...doc.children].indexOf(element) };
}

function headingAbove(block: Element): string | undefined {
  for (let at: Element | null = block; at; at = at.previousElementSibling)
    if (/^H[1-4]$/.test(at.tagName)) return dropNoteQuote(at.textContent ?? '') || undefined;
  return undefined;
}

/** The selection inside a shadow root (Chromium exposes it there), else the document's. */
function selectionIn(root: Node): Selection | null {
  if (root instanceof ShadowRoot && 'getSelection' in root) {
    const read: unknown = root.getSelection;
    if (typeof read === 'function') {
      const selection: unknown = read.call(root);
      if (selection instanceof Selection) return selection;
    }
  }
  return document.getSelection();
}

/** `+` beside the left edge of the block under `target`. */
export function blockTrigger(
  target: EventTarget | null,
  wrapper: Element,
): DropNoteTrigger | undefined {
  const found = target instanceof Node ? blockOf(target) : undefined;
  if (!found) return undefined;
  const box = found.block.getBoundingClientRect();
  const origin = wrapper.getBoundingClientRect();
  return {
    top: box.top - origin.top,
    left: Math.max(0, box.left - origin.left - 26),
    label: '+',
    anchor: {
      quote: dropNoteQuote(found.block.textContent ?? ''),
      heading: headingAbove(found.block),
      blockIndex: found.index,
    },
  };
}

/** `Add note` under the text selected in rendered markdown inside `root`. */
export function selectionTrigger(root: Node, wrapper: Element): DropNoteTrigger | undefined {
  const selection = selectionIn(root);
  const quote = dropNoteQuote(selection?.toString() ?? '');
  if (!selection || !quote || selection.rangeCount === 0) return undefined;
  const range = selection.getRangeAt(0);
  const found = blockOf(range.startContainer);
  if (!found) return undefined;
  const box = range.getBoundingClientRect();
  const origin = wrapper.getBoundingClientRect();
  return {
    top: Math.max(0, box.bottom - origin.top + 4),
    left: Math.max(0, Math.min(box.left - origin.left, origin.width - 90)),
    label: 'Add note',
    anchor: { quote, heading: headingAbove(found.block), blockIndex: found.index },
  };
}

/** Numbers the rendered blocks that notes point at (the rendered HTML is not Lit's). */
export function markNotedBlocks(
  root: ParentNode,
  notes: ReadonlyArray<{ note: DropNote; number: number }>,
): void {
  const doc = root.querySelector('.md-doc-rendered');
  if (!doc) return;
  const numbers = new Map<number, number[]>();
  for (const { note, number } of notes)
    if (note.blockIndex !== undefined)
      numbers.set(note.blockIndex, [...(numbers.get(note.blockIndex) ?? []), number]);
  [...doc.children].forEach((block, index) => {
    if (!(block instanceof HTMLElement)) return;
    const list = numbers.get(index);
    if (list) block.dataset.dnNotes = list.join(' ');
    else delete block.dataset.dnNotes;
  });
}

/** One pointer drawing a pin or box on the overlay layer (the event's `currentTarget`). */
export class DropOverlayGesture {
  /** The mark as drawn so far, for a live preview. */
  region: DropNoteRegion | null = null;
  private pointerId?: number;
  private origin = { x: 0, y: 0 };
  private shape: 'pin' | 'box' = 'pin';

  start(event: PointerEvent, shape: 'pin' | 'box'): boolean {
    const layer = event.currentTarget;
    if (!(layer instanceof Element)) return false;
    event.preventDefault();
    layer.setPointerCapture?.(event.pointerId);
    this.pointerId = event.pointerId;
    this.shape = shape;
    this.origin = this.point(event, layer);
    this.region = this.regionTo(event, layer);
    return true;
  }

  move(event: PointerEvent): boolean {
    const layer = this.layerOf(event);
    if (!layer) return false;
    this.region = this.regionTo(event, layer);
    return true;
  }

  /** The finished mark, once its own pointer lifts. */
  end(event: PointerEvent): DropNoteRegion | undefined {
    const layer = this.layerOf(event);
    if (!layer) return undefined;
    const region = this.regionTo(event, layer);
    this.reset();
    return region;
  }

  cancel(event: PointerEvent): boolean {
    if (!this.layerOf(event)) return false;
    this.reset();
    return true;
  }

  reset(): void {
    this.region = null;
    this.pointerId = undefined;
  }

  private layerOf(event: PointerEvent): Element | undefined {
    const layer = event.currentTarget;
    return this.region && event.pointerId === this.pointerId && layer instanceof Element
      ? layer
      : undefined;
  }

  private point(event: PointerEvent, layer: Element) {
    const box = layer.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }

  private regionTo(event: PointerEvent, layer: Element): DropNoteRegion {
    const { width, height } = layer.getBoundingClientRect();
    return regionFromGesture(this.origin, this.point(event, layer), { width, height }, this.shape);
  }
}

const FLASH_MS = 1400;

/** Scrolls to a rendered Markdown block and highlights it for a moment. */
export function flashBlock(root: ParentNode, index: number): void {
  const block = root.querySelector('.md-doc-rendered:not([hidden])')?.children[index];
  if (!(block instanceof HTMLElement)) return;
  block.scrollIntoView({ block: 'center', behavior: 'smooth' });
  block.dataset.dnFlash = '';
  setTimeout(() => delete block.dataset.dnFlash, FLASH_MS);
}
