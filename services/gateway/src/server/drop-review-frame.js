// Runs inside the static review frame, not in the gateway: picking targets, showing them, and the
// one MessagePort to the host. It sends targets and layout reports, and takes mode and reveal
// commands; it is never given notes, grants or credentials. Inlined by drop-review.ts.
/* global inspector */
const { ready, parentOrigin } = inspector.config;
const SETTLE_MS = 120;
const SAMPLE_GAP_MS = 150;
const UNSTABLE_MS = 3000;
const LOAD_MS = 5000;
const channel = new MessageChannel();
const port = channel.port1;
const send = (message) => port.postMessage({ v: 1, ...message });

document.currentScript.remove();

// ── Outlines ───────────────────────────────────────────────────────────────────────────────────

/** Outlines sit outside <body>, take no pointer, and never count in a target's path. */
function outline(color, fill) {
  const box = document.createElement('div');
  let target;
  const place = () => {
    const at = target?.getBoundingClientRect();
    // A straight arrow has no width or height of its own.
    const pad = at && Math.min(at.width, at.height) < 6 ? 4 : 0;
    const rect = at && new DOMRect(at.x - pad, at.y - pad, at.width + 2 * pad, at.height + 2 * pad);
    const style = rect
      ? `display:block;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;` +
        `position:fixed;box-sizing:border-box;outline:2px solid ${color};background:${fill};` +
        'pointer-events:none;z-index:2147483647'
      : 'display:none';
    box.style.cssText = `all:initial;${style}`.replaceAll(';', '!important;') + '!important';
  };
  return {
    place,
    show(next) {
      target = next;
      if (next && !box.isConnected) document.documentElement.append(box);
      place();
    },
  };
}

const hovered = outline('#5aa9ff', 'transparent');
const revealed = outline('#f5c451', 'rgba(245,196,81,.18)');
let shown;

/** Scrolls what a reader could scroll. A box that clips keeps its position: that is the evidence. */
function bringIntoView(target, el) {
  for (let at = el.parentElement; at && at !== document.body; at = at.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(at);
    const rect = target.getBoundingClientRect();
    const view = at.getBoundingClientRect();
    if (/auto|scroll/u.test(overflowY))
      at.scrollTop += rect.top + rect.height / 2 - view.top - view.height / 2;
    if (/auto|scroll/u.test(overflowX))
      at.scrollLeft += rect.left + rect.width / 2 - view.left - view.width / 2;
  }
  const rect = target.getBoundingClientRect();
  window.scrollBy({
    left: rect.left < 0 || rect.right > innerWidth ? rect.left - 16 : 0,
    top: rect.top + rect.height / 2 - innerHeight / 2,
    behavior: 'instant',
  });
}

/** After a reflow the copy moves only when its target went out of view. */
function showTarget(moved = true) {
  if (!shown) return;
  const target = shown.range ?? shown.el;
  const { top, bottom, left, right } = target.getBoundingClientRect();
  const inView = top >= 0 && bottom <= innerHeight && left >= 0 && right <= innerWidth;
  if (moved || !inView) bringIntoView(target, shown.el);
  revealed.show(target);
}

function reveal(ref, target) {
  const found = inspector.locate(target);
  shown = found.el ? found : undefined;
  if (shown) showTarget();
  else revealed.show(undefined);
  const now = found.match === 'unique' ? inspector.describeFound(found) : undefined;
  send({
    kind: 'target',
    cause: 'reveal',
    ref,
    match: now ? 'unique' : found.match === 'missing' ? 'missing' : 'ambiguous',
    ...(now && { target: now }),
  });
}

// ── Picking ────────────────────────────────────────────────────────────────────────────────────

let mode = 'off';

/** How far around the pointer a diagram part with an id is still meant: arrows are thin. */
const REACH = [4, 8].flatMap((far) =>
  [-far, 0, far].flatMap((x) => [-far, 0, far].map((y) => [x, y])),
);

/** Bare canvas: the drawing itself, or a rectangle behind all of it. */
function isBackdrop(el, svg) {
  if (el === svg) return true;
  if (el.localName !== 'rect' || el.id) return false;
  const [own, all] = [el.getBoundingClientRect(), svg.getBoundingClientRect()];
  return own.width >= all.width * 0.9 && own.height >= all.height * 0.9;
}

/** The element a pointer event is about. Only a miss, on bare canvas, looks around for a part. */
function targetOf({ target, clientX, clientY }) {
  if (!(target instanceof Element)) return undefined;
  const svg = inspector.drawingOf(target);
  if (svg && isBackdrop(target, svg))
    for (const [x, y] of REACH) {
      const near = document.elementFromPoint(clientX + x, clientY + y);
      if (!near || near === target || near === svg || !svg.contains(near)) continue;
      const part = inspector.partOf(near);
      if (part.id) return part;
    }
  return inspector.partOf(target);
}

function pick(event) {
  const selection = getSelection();
  const range =
    selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : undefined;
  const text = range && inspector.describeRange(range);
  const el = targetOf(event);
  if (!text && !el) return;
  shown = text ? { el: range.startContainer.parentElement, range } : { el };
  revealed.show(shown.range ?? shown.el);
  send({ kind: 'target', cause: 'pick', target: text ?? inspector.describe(el) });
}

/** Nothing in the copy navigates, submits, toggles or is typed into; in Inspect mode a click picks. */
function onClick(event) {
  event.preventDefault();
  event.stopImmediatePropagation();
  if (mode === 'inspect' && event.isTrusted && event.type === 'click') pick(event);
}

function onCommand({ data }) {
  if (data?.kind === 'mode') {
    mode = data.mode === 'inspect' ? 'inspect' : 'off';
    if (mode === 'off') hovered.show(undefined);
  } else if (data?.kind === 'reveal') reveal(data.ref, data.target);
}

// ── Layout ─────────────────────────────────────────────────────────────────────────────────────

let timer;
let attempt = 0;
let settled = false;

/** Moving parts are held at their end (or start, when they never end), so two samples can agree. */
function holdAnimations() {
  for (const animation of document.getAnimations()) {
    if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
    else {
      animation.pause();
      animation.currentTime = 0;
    }
  }
}

function report(findings, reason) {
  send({
    kind: 'layout',
    report: {
      width: innerWidth,
      height: innerHeight,
      complete: !reason,
      findings,
      ...(reason && { reason }),
    },
  });
}

/** Reports once two samples in a row agree, or says why the check is incomplete. */
function sample(id, began, previous) {
  if (id !== attempt) return;
  holdAnimations();
  const { findings, reason } = inspector.audit();
  if (reason === 'nodes' || reason === 'time') return report(findings, reason);
  const seen = JSON.stringify([innerWidth, innerHeight, findings]);
  if (seen === previous && document.fonts.status === 'loaded') return report(findings, reason);
  if (performance.now() - began > UNSTABLE_MS) return report(findings, 'unstable');
  timer = setTimeout(sample, SAMPLE_GAP_MS, id, began, seen);
}

/** Resizes and changes that come together are one check. */
function schedule() {
  if (!settled) return;
  clearTimeout(timer);
  attempt += 1;
  timer = setTimeout(sample, SETTLE_MS, attempt, performance.now() + SETTLE_MS, undefined);
}

async function settle() {
  const loaded =
    document.readyState === 'complete' ||
    new Promise((resolve) => addEventListener('load', resolve, { once: true }));
  await Promise.race([
    Promise.all([loaded, document.fonts.ready]),
    new Promise((resolve) => setTimeout(resolve, LOAD_MS)),
  ]);
  settled = true;
  schedule();
}

/** An image's id can stand in for a method of the form that owns it. */
function freeFormMethods() {
  // A form that starts inside a table owns what follows it there, without being around it.
  const tables = new Set();
  for (const form of document.querySelectorAll('table form')) tables.add(form.closest('table'));
  for (const image of document.querySelectorAll('img[id]')) {
    if (!(image.id in HTMLFormElement.prototype)) continue;
    let at = image.parentElement;
    while (at && at.localName !== 'form' && !tables.has(at)) at = at.parentElement;
    if (at) image.removeAttribute('id');
  }
}

function start() {
  freeFormMethods();
  for (const type of ['click', 'auxclick', 'submit', 'dragstart', 'beforeinput'])
    addEventListener(type, onClick, true);
  addEventListener('pointermove', (event) => {
    if (mode === 'inspect') hovered.show(targetOf(event));
  });
  document.documentElement.addEventListener('pointerleave', () => hovered.show(undefined));
  addEventListener('scroll', () => [hovered, revealed].forEach((box) => box.place()), true);
  addEventListener('resize', () => {
    hovered.show(undefined);
    showTarget(false);
    schedule();
  });
  new MutationObserver(schedule).observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  port.onmessage = onCommand;
  parent.postMessage(ready, parentOrigin, [channel.port2]);
  void settle();
}

// Opened on its own there is no host to report to, and the copy stays inert.
if (parent !== window) addEventListener('DOMContentLoaded', start, { once: true });
