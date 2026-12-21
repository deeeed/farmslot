// Runs inside the static review frame, not in the gateway: one measurement of the page for
// content past its edge, cut-off controls or text, and opaque overlap. Inlined by drop-review.ts.
/* global inspector */
const { limits } = inspector.config;
const NODES_MAX = 6000;
const SAMPLE_MS = 400;
const OVERFLOW_MAX = 5;
const CONTROLS =
  'a[href], button, input:not([type="hidden"]), select, textarea, summary, ' +
  '[role="button"], [role="link"], [role="tab"], [role="switch"], [role="checkbox"]';
const LAYERS = 'dialog, [popover], [role="dialog"], [aria-modal="true"], [role="tooltip"]';
const SHOWN = {
  opacityProperty: true,
  visibilityProperty: true,
  contentVisibilityAuto: true,
  checkOpacity: true,
  checkVisibilityCSS: true,
};

const round = (value) => Math.round(value * 10) / 10;
const cuts = (overflow) => overflow === 'hidden' || overflow === 'clip';
const scrolls = (overflow) => overflow === 'auto' || overflow === 'scroll';

/** One pass over the page: styles are read once per element. */
class Audit {
  constructor() {
    this.started = performance.now();
    this.styles = new Map();
    this.findings = [];
    this.reported = new Set();
    const root = document.documentElement;
    const body = document.body;
    this.page = document.scrollingElement ?? root;
    this.vw = this.page.clientWidth;
    this.vh = innerHeight;
    // The body's overflow applies to the viewport unless the root element sets its own.
    this.viewport = this.style(this.style(root).overflowX === 'visible' ? body : root).overflowX;
    this.bodyPropagates = this.style(root).overflowX === 'visible';
  }

  get late() {
    return performance.now() - this.started > SAMPLE_MS;
  }

  style(el) {
    let css = this.styles.get(el);
    if (!css) this.styles.set(el, (css = getComputedStyle(el)));
    return css;
  }

  report(rule, el, px, box, extra = {}) {
    this.reported.add(el);
    this.findings.push({
      rule,
      el,
      px: round(px),
      box: {
        x: Math.round(box.left + scrollX),
        y: Math.round(box.top + scrollY),
        width: Math.round(box.right - box.left),
        height: Math.round(box.bottom - box.top),
      },
      ...extra,
    });
  }

  /** The element, or something around it, already has a finding. */
  known(el) {
    for (let at = el; at; at = at.parentElement) if (this.reported.has(at)) return true;
    return false;
  }

  /**
   * What is left of `box` after every ancestor (and `el` itself for its own text) has clipped it,
   * and the largest cut. Scrollers, ellipses and line clamps hide content on purpose.
   */
  clip(el, box, own) {
    const seen = { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
    const slack = own ? { x: 1, y: Math.max(4, own * 0.35) } : { x: 1.5, y: 1.5 };
    const free = { x: false, y: false };
    let worst;
    const trim = (axis, low, high, edge, mode) => {
      const reachable = free[axis] || scrolls(mode);
      for (const [side, cut] of [
        [low, edge[low] - seen[low]],
        [high, seen[high] - edge[high]],
      ]) {
        if (cut <= 0) continue;
        seen[side] = edge[side];
        if (!reachable && cut > slack[axis] && cut > (worst?.px ?? 0)) worst = { side, px: cut };
      }
      if (reachable) free[axis] = true;
    };
    let position = own ? 'static' : this.style(el).position;
    for (let at = own ? el : el.parentElement; at; at = at.parentElement) {
      const css = this.style(at);
      const contains = css.transform !== 'none' || css.filter !== 'none';
      if (position === 'fixed' && !contains) continue;
      if (position === 'absolute' && css.position === 'static' && !contains) continue;
      position = css.position;
      if (at === document.documentElement || (at === document.body && this.bodyPropagates)) break;
      if (css.textOverflow === 'ellipsis') free.x = true;
      if (css.webkitLineClamp !== 'none') free.y = true;
      const { overflowX, overflowY } = css;
      if (overflowX === 'visible' && overflowY === 'visible') continue;
      const rect = at.getBoundingClientRect();
      const edge = {
        left: rect.left + at.clientLeft,
        top: rect.top + at.clientTop,
        right: rect.right - parseFloat(css.borderRightWidth),
        bottom: rect.bottom - parseFloat(css.borderBottomWidth),
      };
      if (overflowX !== 'visible') trim('x', 'left', 'right', edge, overflowX);
      if (overflowY !== 'visible') trim('y', 'top', 'bottom', edge, overflowY);
    }
    // Nothing scrolls to the left of the page; its right edge cuts only when it cannot scroll.
    const right = cuts(this.viewport) ? this.vw - scrollX : Infinity;
    if (position !== 'fixed') trim('x', 'left', 'right', { left: -scrollX, right }, 'hidden');
    const hidden = seen.right - seen.left <= 1 || seen.bottom - seen.top <= 1;
    return { seen, hidden, worst: hidden ? undefined : worst };
  }

  /** Visible controls and elements with text of their own, in document order. */
  collect(elements) {
    this.items = [];
    this.boxes = [];
    for (const el of elements) {
      if (el.ownerSVGElement || !el.checkVisibility(SHOWN)) continue;
      const box = el.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) this.boxes.push({ el, box });
      const lines = this.ownText(el);
      if (el.matches(CONTROLS)) this.items.push({ el, box });
      if (lines.length > 0) this.items.push({ el, box: this.union(lines), lines });
      if (this.late) return false;
    }
    return true;
  }

  ownText(el) {
    if (el.matches('textarea, select, option, script, style, template')) return [];
    const lines = [];
    for (const node of el.childNodes) {
      if (node.nodeType !== Node.TEXT_NODE || !node.data.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const line of range.getClientRects()) if (line.width > 1) lines.push(line);
    }
    return lines;
  }

  union(rects) {
    const all = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
    for (const { left, top, right, bottom } of rects) {
      all.left = Math.min(all.left, left);
      all.top = Math.min(all.top, top);
      all.right = Math.max(all.right, right);
      all.bottom = Math.max(all.bottom, bottom);
    }
    return all;
  }

  /** The innermost elements that stretch the page sideways. */
  overflow() {
    const extra = this.page.scrollWidth - this.vw;
    if (extra <= 1 || cuts(this.viewport)) return true;
    const edge = this.vw - scrollX;
    const texts = this.items.filter((item) => item.lines);
    const wide = [];
    // How far right anything inside an element reaches.
    const inside = new Map();
    for (const { el, box, lines } of [...this.boxes, ...texts]) {
      if (this.late) return false;
      if (box.right <= edge + 1 || this.style(el).position === 'fixed') continue;
      const { right } = this.clip(el, box, lines && 1).seen;
      if (right <= edge + 1) continue;
      wide.push({ el, box, right });
      for (let at = el.parentElement; at && !(inside.get(at) >= right); at = at.parentElement)
        inside.set(at, right);
    }
    const inner = wide.filter(({ el, right }) => !(inside.get(el) >= right - 1));
    inner.sort((a, b) => b.right - a.right);
    const shown = new Set();
    for (const { el, box, right } of inner) {
      // Around or inside one already listed, it is the same problem.
      if ([...shown].some((other) => other.contains(el) || el.contains(other))) continue;
      shown.add(el);
      this.report('page-overflow', el, right - edge, box, { side: 'right' });
      if (shown.size === OVERFLOW_MAX) break;
    }
    if (shown.size === 0)
      this.report('page-overflow', document.body, extra, document.body.getBoundingClientRect(), {
        side: 'right',
      });
    return true;
  }

  /** Controls and text partly cut off. What is entirely hidden is hidden on purpose. */
  clipped() {
    for (const item of this.items) {
      const { el, box, lines } = item;
      const { seen, hidden, worst } = this.clip(el, box, lines?.[0].height);
      item.seen = hidden ? undefined : seen;
      if (worst && !this.known(el)) this.report('clipped', el, worst.px, box, { side: worst.side });
      if (this.late) return false;
    }
    return true;
  }

  /** Page points to test, by the screenful they are read on. */
  points() {
    const pages = new Map();
    const add = (item, x, y) => {
      const { left, top, right, bottom } = item.seen;
      if (x <= left || x >= right || y <= top || y >= bottom) return;
      const page = Math.floor((y + scrollY) / this.vh);
      if (!pages.has(page)) pages.set(page, []);
      pages.get(page).push({ item, x: x + scrollX, y: y + scrollY });
    };
    for (const item of this.items) {
      if (!item.seen || this.known(item.el) || this.pinned(item.el)) continue;
      if (this.style(item.el).pointerEvents === 'none') continue;
      item.hits = new Map();
      const { left, top, right, bottom } = item.seen;
      if (item.lines) {
        for (const line of item.lines.slice(0, 4))
          for (const share of [0.15, 0.5, 0.85])
            add(item, line.left + line.width * share, line.top + line.height / 2);
        continue;
      }
      for (const [x, y] of [
        [0.5, 0.5],
        [0.2, 0.25],
        [0.8, 0.25],
        [0.2, 0.75],
        [0.8, 0.75],
      ])
        add(item, left + (right - left) * x, top + (bottom - top) * y);
    }
    return pages;
  }

  /** Stays put while the page scrolls, so what it covers can be scrolled clear. */
  pinned(el) {
    for (let at = el; at; at = at.parentElement)
      if (['fixed', 'sticky'].includes(this.style(at).position)) return true;
    return false;
  }

  opaque(el) {
    const css = this.style(el);
    if (Number(css.opacity) < 0.9) return false;
    if (css.backgroundImage !== 'none' || el.matches('img, video, canvas')) return true;
    const alpha = /(?:\/|rgba\([^)]*,)\s*([\d.]+)\s*\)$/u.exec(css.backgroundColor);
    return alpha ? Number(alpha[1]) >= 0.9 : css.backgroundColor !== 'transparent';
  }

  /** The opaque element drawn over `el` where `hit` was found, if there is one. */
  cover(hit, el) {
    if (!hit || el.contains(hit) || hit.contains(el) || hit.closest(LAYERS)) return undefined;
    if (hit.contains(el.closest('label')) || this.pinned(hit)) return undefined;
    for (let at = hit; at && !at.contains(el); at = at.parentElement)
      if (this.opaque(at)) return at;
    return undefined;
  }

  overlap() {
    const from = { left: scrollX, top: scrollY, behavior: 'instant' };
    const pages = this.points();
    let done = true;
    for (const [page, points] of pages) {
      // No frame is drawn before the scroll is put back below.
      if (this.page.scrollHeight > this.vh)
        window.scrollTo({ left: 0, top: page * this.vh, behavior: 'instant' });
      for (const { item, x, y } of points) {
        const by = this.cover(document.elementFromPoint(x - scrollX, y - scrollY), item.el);
        if (by) item.hits.set(by, (item.hits.get(by) ?? 0) + 1);
        if (this.late) {
          done = false;
          break;
        }
      }
      if (!done) break;
    }
    window.scrollTo(from);
    for (const { el, seen, lines, hits } of this.items) {
      const [by, count] = [...(hits ?? [])].sort((a, b) => b[1] - a[1])[0] ?? [];
      if (!by || count < (lines ? 1 : 2) || this.known(el)) continue;
      const over = by.getBoundingClientRect();
      const box = {
        left: Math.max(seen.left, over.left),
        top: Math.max(seen.top, over.top),
        right: Math.min(seen.right, over.right),
        bottom: Math.min(seen.bottom, over.bottom),
      };
      const px = Math.min(box.right - box.left, box.bottom - box.top);
      if (px >= 4) this.report('overlap', el, px, box, { by });
    }
    return done;
  }
}

function run() {
  const elements = document.body.getElementsByTagName('*');
  if (elements.length > NODES_MAX) return { findings: [], reason: 'nodes' };
  const audit = new Audit();
  const done = audit.collect(elements) && audit.overflow() && audit.clipped() && audit.overlap();
  const width = innerWidth;
  const findings = audit.findings.slice(0, limits.findings).map(({ el, by, ...finding }) => ({
    ...finding,
    width,
    target: inspector.describe(el),
    ...(by && { by: inspector.present({ ...inspector.naming(by), quote: inspector.quoteOf(by) }) }),
  }));
  if (!done) return { findings, reason: 'time' };
  return { findings, reason: audit.findings.length > limits.findings ? 'findings' : undefined };
}

inspector.audit = run;
