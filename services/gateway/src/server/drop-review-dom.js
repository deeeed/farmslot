// Runs inside the static review frame, not in the gateway: elements and text as review targets,
// and finding a target again. Inlined by drop-review.ts; the files share `inspector`.
/* global inspector */
const { limits, blanks } = inspector.config;
const BLANKS = new RegExp(blanks, 'gu');
const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
const SILENT = 'script, style, template, title';
const BUTTON_INPUTS = new Set(['submit', 'button', 'reset']);
const SEARCH_MAX = 5000;
const SEARCH_TEXT_MAX = 2_000_000;

const flat = (text) => text.replace(BLANKS, ' ').trim();
const plain = (text, max) => {
  const line = flat(text);
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
const head = (text) => flat(flat(text).slice(0, limits.context));
const tail = (text) => flat(flat(text).slice(-limits.context));

/** Shown text under `root`, never what a reader typed into a field. */
function* textNodes(root) {
  if (root.closest(`${EDITABLE}, ${SILENT}`)) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node instanceof Element
        ? node.matches(`${EDITABLE}, ${SILENT}`)
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_SKIP
        : NodeFilter.FILTER_ACCEPT,
  });
  while (walker.nextNode()) yield walker.currentNode;
}

/** The first line of an element's text: enough for a quote, however large the element is. */
function shownText(root) {
  let text = '';
  for (const node of textNodes(root)) {
    text = `${text}${node.data}`.replace(BLANKS, ' ');
    if (text.length > limits.quote + 2) break;
  }
  return text;
}

/** What a control or image is called when it has no text of its own. */
function label(el) {
  if (el.localName === 'input' && BUTTON_INPUTS.has(el.type) && el.getAttribute('value'))
    return el.getAttribute('value');
  for (const name of ['aria-label', 'alt', 'placeholder'])
    if (el.getAttribute(name)) return el.getAttribute(name);
  const title = el instanceof SVGElement && [...el.children].find((at) => at.localName === 'title');
  return title ? title.textContent : '';
}

const quoteOf = (el) => plain(shownText(el), limits.quote) || plain(label(el), limits.quote);

function pathOf(el) {
  const path = [];
  for (let at = el; at.parentElement; at = at.parentElement)
    path.unshift([...at.parentElement.children].indexOf(at));
  return path;
}

function elementAt(path) {
  let at = document.documentElement;
  for (const index of path) at = at?.children[index];
  return at;
}

const byId = (id) => {
  const found = document.querySelectorAll(`#${CSS.escape(id)}`);
  return found.length === 1 ? found[0] : undefined;
};

const uniqueId = (el) =>
  el.id && plain(el.id, limits.id) === el.id && byId(el.id) ? el.id : undefined;

/** Shapes a node or an arrow without an id can have and still be one part of a diagram. */
const PART_SHAPES_MAX = 3;
/** A group with more elements than this holds several parts, whatever they are. */
const PART_ELEMENTS_MAX = 300;
const SHAPES = 'rect, circle, ellipse, polygon, polyline, path, line, image, use';
/** Parts of an SVG that are never drawn where they stand. */
const UNDRAWN = 'title, desc, metadata, defs, symbol, marker, clipPath, mask, pattern';

const surveys = new WeakMap();

/**
 * Whether a group is around several parts of a diagram (`holds`), and whether it is small enough
 * to be one part itself (`single`). The copy does not change, so each group is looked at once.
 */
function survey(group) {
  const known = surveys.get(group);
  if (known) return known;
  const walker = document.createTreeWalker(group, NodeFilter.SHOW_ELEMENT, (el) =>
    el.matches(UNDRAWN) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  );
  let [ids, shapes, elements] = [0, 0, 0];
  let nested = false;
  while (elements <= PART_ELEMENTS_MAX && walker.nextNode()) {
    const el = walker.currentNode;
    elements += 1;
    if (el.id) ids += 1;
    if (el.localName === 'g') nested = true;
    if (el.matches(SHAPES)) shapes += 1;
    if (ids > 1 && (nested || shapes > PART_SHAPES_MAX)) break;
  }
  const large = elements > PART_ELEMENTS_MAX;
  const found = {
    holds: large || ids > 1,
    single: !large && !nested && shapes <= PART_SHAPES_MAX,
  };
  surveys.set(group, found);
  return found;
}

/** The outermost inline SVG around `el`, `el` included. */
function drawingOf(el) {
  let svg;
  for (let at = el; at; at = at.parentElement) if (at instanceof SVGSVGElement) svg = at;
  return svg;
}

/**
 * What a click on `el` means. Inside an inline SVG it is the node or arrow the shape or label
 * belongs to: the nearest part with an id, else the small labelled group around it, else `el`.
 */
function partOf(el) {
  const svg = drawingOf(el);
  if (!svg) return el;
  const inside = [];
  for (let at = el; at !== svg; at = at.parentElement) inside.push(at);
  const named = inside.find((at) => uniqueId(at) && (at === el || !survey(at).holds));
  if (named) return named;
  const group = inside.find((at) => at.localName === 'g');
  if (group && survey(group).single && quoteOf(group)) return group;
  return el.closest('text') ?? el;
}

function sectionOf(el) {
  for (let at = el.parentElement; at; at = at.parentElement) if (uniqueId(at)) return uniqueId(at);
  return undefined;
}

/** Leaves out empty fields: the host rejects them. */
const present = (fields) =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined && value !== ''),
  );

const naming = (el) => ({ tag: el.localName, id: uniqueId(el), section: sectionOf(el) });

/** The nearest element shallow enough to have a path, inside the light DOM. */
function addressable(el) {
  let at = el;
  while (at.getRootNode() !== document) at = at.getRootNode().host;
  let depth = pathOf(at).length;
  for (; depth > limits.depth; depth--) at = at.parentElement;
  return at;
}

function describe(target) {
  const el = addressable(target);
  const { previousElementSibling: previous, nextElementSibling: next } = el;
  return present({
    ...naming(el),
    path: pathOf(el),
    quote: quoteOf(el),
    before: previous ? tail(shownText(previous)) : '',
    after: next ? head(shownText(next)) : '',
    viewport: { width: innerWidth, height: innerHeight },
  });
}

/** `node`'s start within the text of `root`. */
function offsetIn(root, node) {
  let offset = 0;
  for (const at of textNodes(root)) {
    if (at === node) return offset;
    offset += at.data.length;
  }
  return offset;
}

/** The selected text as a target, or undefined when only blank or editable text is selected. */
function describeRange(range) {
  const common = range.commonAncestorContainer;
  const root = common instanceof Element ? common : common.parentElement;
  if (!root || root.getRootNode() !== document || pathOf(root).length > limits.depth)
    return undefined;
  const parts = [];
  let before = '';
  let after = '';
  for (const node of textNodes(root)) {
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : node.data.length;
    if (range.comparePoint(node, node.data.length) < 0)
      before = `${before}${node.data}`.slice(-2000);
    else if (range.comparePoint(node, 0) > 0) {
      if (after.length < 2000) after += node.data;
    } else {
      before += node.data.slice(0, from);
      parts.push({ node, from, to });
      after += node.data.slice(to);
    }
  }
  const quote = plain(
    parts.map(({ node, from, to }) => node.data.slice(from, to)).join(''),
    limits.quote,
  );
  const [first, last] = [parts[0], parts.at(-1)];
  if (!quote) return undefined;
  const point = ({ node }, offset) => ({
    path: pathOf(node.parentElement),
    offset: offsetIn(node.parentElement, node) + offset,
  });
  const target = { start: point(first, first.from), end: point(last, last.to) };
  if (Math.max(target.start.path.length, target.end.path.length) > limits.depth) return undefined;
  return present({
    ...naming(root),
    path: pathOf(root),
    quote,
    before: tail(before),
    after: head(after),
    range: target,
    viewport: { width: innerWidth, height: innerHeight },
  });
}

/** Every place `quote` reads in the text of `root`, as ranges, while `search` has text left. */
function rangesOf(root, quote, search) {
  const nodes = [];
  let text = '';
  for (const node of textNodes(root)) {
    search.text -= node.data.length;
    if (search.text < 0) break;
    nodes.push({ node, at: text.length });
    text += node.data;
  }
  const words = quote.replace(/…$/u, '').trim().split(' ');
  const pattern = new RegExp(words.map(escapeWord).join(blanks), 'gu');
  const boundary = (offset, end) => {
    const holder = nodes.findLast(({ at }) => (end ? at < offset : at <= offset)) ?? nodes[0];
    return [holder.node, Math.min(offset - holder.at, holder.node.data.length)];
  };
  return [...text.matchAll(pattern)].map((match) => {
    const range = document.createRange();
    range.setStart(...boundary(match.index, false));
    range.setEnd(...boundary(match.index + match[0].length, true));
    return range;
  });
}

const escapeWord = (word) => word.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&');

const holderOf = (range) => {
  const common = range.commonAncestorContainer;
  return common instanceof Element ? common : common.parentElement;
};

/** Elements, and ranges in them, that read exactly as the target did; `partial` when it gave up. */
function candidates(target) {
  const named = target.id ? byId(target.id) : undefined;
  const all = named ? [named] : [...document.getElementsByTagName(target.tag)];
  const matching = all.slice(0, SEARCH_MAX).filter((el) => el.localName === target.tag);
  const search = { text: SEARCH_TEXT_MAX };
  const found = target.range
    ? matching.flatMap((el) =>
        rangesOf(el, target.quote, search)
          .filter((range) => holderOf(range) === el)
          .map((range) => ({ el, range })),
      )
    : matching.filter((el) => quoteOf(el) === target.quote).map((el) => ({ el }));
  return { found, partial: all.length > SEARCH_MAX || search.text < 0 };
}

const describeFound = ({ el, range }) => (range ? describeRange(range) : describe(el));

/**
 * Where a target is now. `unique` only when exactly one place reads the same: by id, by text, or
 * by text and what surrounds it, after looking everywhere. Otherwise the original position is
 * shown if it still matches.
 */
function locate(target) {
  if (!target.quote) {
    const el = target.id ? byId(target.id) : elementAt(target.path);
    if (el?.localName !== target.tag) return { match: 'missing' };
    return target.id ? { match: 'unique', el } : { match: 'ambiguous', el };
  }
  const { found, partial } = candidates(target);
  if (found.length === 1 && !partial) return { match: 'unique', ...found[0] };
  const described = found.map((entry) => ({ ...entry, now: describeFound(entry) }));
  const alike = described.filter(
    ({ now }) => now && now.before === target.before && now.after === target.after,
  );
  if (alike.length === 1 && !partial) return { match: 'unique', ...alike[0] };
  const path = target.path.join();
  const start = target.range?.start.offset;
  const there = described.find(
    ({ now }) => now?.path.join() === path && now.range?.start.offset === start,
  );
  return { match: found.length > 0 || partial ? 'ambiguous' : 'missing', ...there };
}

Object.assign(inspector, {
  describe,
  describeRange,
  describeFound,
  drawingOf,
  locate,
  naming,
  partOf,
  plain,
  quoteOf,
  present,
});
