import { draftToken } from './inline-token-draft.js';

/** Between the editor's DOM (text nodes, chips and a closing `<br>`) and offsets in its draft. */

const isChip = (node: Node): node is HTMLElement =>
  node instanceof HTMLElement && node.dataset.token !== undefined;
/** Gives the caret a line to stand on after a final newline or chip; it is not part of the draft. */
const isTail = (node: Node) => node instanceof HTMLBRElement && node.dataset.tail !== undefined;

const isBlock = (node: Node): node is HTMLElement =>
  node instanceof HTMLElement && (node.tagName === 'DIV' || node.tagName === 'P');

function nodeDraft(node: Node, index = 0): string {
  if (node instanceof Text) return node.data.replaceAll('\uFFFC', '');
  if (isChip(node)) return draftToken(node.dataset.token!);
  if (isTail(node)) return '';
  if (node instanceof HTMLBRElement) return '\n';
  if (isBlock(node)) {
    const children = [...node.childNodes].filter((child) => !isTail(child));
    const emptyLine = children.length === 1 && children[0] instanceof HTMLBRElement;
    const inner = emptyLine ? '' : children.map((child, i) => nodeDraft(child, i)).join('');
    return (index > 0 ? '\n' : '') + inner;
  }
  return [...node.childNodes].map((child, i) => nodeDraft(child, i)).join('');
}

export const readDraft = (root: Node): string => nodeDraft(root);

/** Whether the browser left only what `drawDraft` would have drawn. */
export const isCleanDraft = (root: Node): boolean =>
  [...root.childNodes].every((node) => node instanceof Text || isChip(node) || isTail(node));

export function drawTail(root: HTMLElement): void {
  const tails = [...root.childNodes].filter(isTail);
  const nodes = [...root.childNodes].filter((node) => !isTail(node) && nodeDraft(node));
  const last = nodes.at(-1);
  const wanted = Boolean(last && (isChip(last) || nodeDraft(last).endsWith('\n')));
  if (wanted && tails.length === 1 && root.lastChild === tails[0]) return;
  for (const tail of tails) tail.remove();
  if (!last) root.replaceChildren();
  if (!wanted) return;
  const tail = document.createElement('br');
  tail.dataset.tail = '';
  root.append(tail);
}

/** The draft offset of a DOM position. Inside a chip there is none, so it counts as after it. */
export function draftOffset(root: Node, node: Node, offset: number): number {
  if (node === root) {
    return [...root.childNodes]
      .slice(0, offset)
      .reduce((length, child) => length + nodeDraft(child).length, 0);
  }
  let child = node;
  let inside = node instanceof Text ? offset : 0;
  while (child.parentNode && child.parentNode !== root) {
    for (let prior = child.previousSibling; prior; prior = prior.previousSibling)
      inside += nodeDraft(prior).length;
    child = child.parentNode;
  }
  if (isChip(child)) inside = nodeDraft(child).length;
  let before = 0;
  for (let prior = child.previousSibling; prior; prior = prior.previousSibling)
    before += nodeDraft(prior).length;
  return before + inside;
}

export function draftPosition(root: Node, offset: number): [Node, number] {
  let left = offset;
  const nodes = [...root.childNodes];
  for (const [index, node] of nodes.entries()) {
    const { length } = nodeDraft(node);
    if (node instanceof Text && left <= length) return [node, left];
    if (left === 0) return [root, index];
    left -= length;
  }
  return [root, nodes.filter((node) => !isTail(node)).length];
}

/** The selection inside `root`, which a shadow tree hides from `document.getSelection()`. */
export function selectionIn(root: HTMLElement): { start: number; end: number } | undefined {
  const tree = root.getRootNode();
  const selection = document.getSelection();
  if (!selection || !(tree instanceof ShadowRoot || tree instanceof Document)) return undefined;
  let range: StaticRange | undefined;
  if (tree instanceof ShadowRoot && 'getComposedRanges' in selection) {
    range = selection.getComposedRanges({ shadowRoots: [tree] })[0];
  } else {
    // Chromium before 137 reads it from the shadow root; Firefox sees through to it.
    const own: unknown = Reflect.get(tree, 'getSelection');
    const shown: unknown = typeof own === 'function' ? Reflect.apply(own, tree, []) : selection;
    if (shown instanceof Selection && shown.rangeCount) range = shown.getRangeAt(0);
  }
  if (!range || !root.contains(range.startContainer) || !root.contains(range.endContainer))
    return undefined;
  return {
    start: draftOffset(root, range.startContainer, range.startOffset),
    end: draftOffset(root, range.endContainer, range.endOffset),
  };
}

/** The caret of a text box stays in view as it moves; an edit made by script has to see to it. */
export function revealCaret(root: HTMLElement, offset: number): void {
  const range = document.createRange();
  const [node, at] = draftPosition(root, offset);
  range.setStart(node, at);
  let rect: DOMRect | undefined = [...range.getClientRects()].at(-1);
  if (!rect) {
    const child = node === root ? root.childNodes[at] : undefined;
    const beside = child ?? root.lastChild;
    if (beside instanceof Element) rect = beside.getBoundingClientRect();
  }
  if (!rect) return;
  const box = root.getBoundingClientRect();
  if (rect.bottom > box.bottom - 4) root.scrollTop += rect.bottom - box.bottom + 8;
  else if (rect.top < box.top + 4) root.scrollTop -= box.top - rect.top + 8;
}
