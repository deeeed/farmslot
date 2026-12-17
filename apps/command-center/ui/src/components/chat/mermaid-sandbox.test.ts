import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { installFakeGateway } from '../../testing/fake-gateway.js';
import { chatMarkdownHtml } from '../../utils/markdown.js';

import {
  ARROW_PAN_SHIFT_MULTIPLIER,
  ARROW_PAN_STEP_PX,
  arrowPanDelta,
  fitScale,
  openMermaidDialog,
  zoomFloor,
} from './mermaid-dialog.js';
import {
  buildRendererSrcdoc,
  MERMAID_RENDERER_CSP,
  parseSvgDimensions,
  rememberViewState,
  serialized,
  svgToImageDataUrl,
  viewStateFor,
} from './mermaid-sandbox.js';

const NONCE = '0123456789abcdef0123456789abcdef';

test('the render frame policy allows no network and only its nonced module script', () => {
  assert.equal(
    MERMAID_RENDERER_CSP(NONCE),
    "default-src 'none'; base-uri 'none'; form-action 'none'; " +
      `script-src 'self' 'nonce-${NONCE}'; style-src 'unsafe-inline'; img-src data:; font-src data:;`,
  );
  for (const nonce of ['', 'abc', NONCE.toUpperCase(), `${NONCE.slice(0, 30)}"'`, `${NONCE}0`])
    assert.throws(() => MERMAID_RENDERER_CSP(nonce), /nonce/, nonce);
});

test('the frame document puts the policy first and loads the renderer as an attribute URL', () => {
  const srcdoc = buildRendererSrcdoc('https://cc.test/assets/frame.js?a=1&b="><script>x', NONCE);
  assert.ok(srcdoc.indexOf('Content-Security-Policy') < srcdoc.indexOf('<script'));
  assert.ok(
    srcdoc.includes(
      `<script type="module" nonce="${NONCE}" src="https://cc.test/assets/frame.js?a=1&amp;b=&quot;&gt;&lt;script&gt;x"></script>`,
    ),
  );
  assert.equal(srcdoc.match(/<script/g)?.length, 1);
  assert.throws(() => buildRendererSrcdoc('/frame.js', 'x"><script>'), /nonce/);
});

test('an SVG document becomes an image data URL, and nothing else does', () => {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="5"><text>a&b</text></svg>';
  const url = svgToImageDataUrl(`  ${svg}\n`);
  assert.equal(url, `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
  assert.doesNotMatch(url, /[<>"&#\s]/);
  assert.throws(() => svgToImageDataUrl('<html><svg/></html>'), /SVG/);
});

test('the SVG size comes from the viewBox, else numeric width and height', () => {
  assert.deepEqual(parseSvgDimensions('<svg viewBox="0 0 821.5 300" width="100%">'), {
    width: 821.5,
    height: 300,
  });
  assert.deepEqual(parseSvgDimensions('<svg width="40" height="20">'), { width: 40, height: 20 });
  assert.equal(parseSvgDimensions('<svg width="100%">'), null);
  assert.equal(parseSvgDimensions('<g viewBox="0 0 1 1">'), null);
});

test('Fit shows a huge diagram whole, and Zoom out never goes below it', () => {
  const huge = fitScale(100, 100, 100_000, 100_000);
  assert.equal(huge, 0.00095);
  assert.equal(zoomFloor(huge), huge);
  assert.equal(fitScale(1000, 800, 10, 10), 8);
  assert.equal(fitScale(1000, 800, 500, 400), 1.9);
  assert.equal(zoomFloor(1.9), 0.1);
  assert.equal(fitScale(0, 800, 500, 400), 1);
});

test('renders run one at a time, in order, and each keeps its own failure', async () => {
  const order: string[] = [];
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const first = serialized(() =>
    held.then(() => order.push('first') && Promise.reject(Error('x'))),
  );
  const second = serialized(async () => order.push('second'));
  await Promise.resolve();
  assert.deepEqual(order, []);
  release();
  await assert.rejects(first, /x/);
  await second;
  assert.deepEqual(order, ['first', 'second']);
});

test('a re-created block gets back its Diagram/Source and Wrap choice', () => {
  const source = 'flowchart LR\n  remembered --> view';
  assert.equal(viewStateFor(source), undefined);
  rememberViewState(source, { view: 'source', wrap: false });
  assert.deepEqual(viewStateFor(source), { view: 'source', wrap: false });
});

test('a mermaid fence becomes a diagram element around its escaped source', () => {
  const closed = chatMarkdownHtml('```mermaid\nflowchart LR\n  A[<b>x</b>] --> B\n```');
  assert.equal(
    closed,
    '<cm-mermaid-diagram data-complete="true"><pre><code>flowchart LR\n  A[&lt;b&gt;x&lt;/b&gt;] --&gt; B</code></pre></cm-mermaid-diagram>',
  );
  assert.match(chatMarkdownHtml('~~~~ mermaid title\ngraph TD\n~~~~\n'), /data-complete="true"/);
  // Still streaming: the fence has not closed, so the element waits instead of drawing.
  assert.match(chatMarkdownHtml('```mermaid\nflowchart LR\n  A --> B'), /data-complete="false"/);
  assert.doesNotMatch(chatMarkdownHtml('```mermaidx\ngraph TD\n```'), /cm-mermaid-diagram/);
});

test('a mermaid fence closes only on a line of its own character, at least as long', () => {
  const open = '````mermaid\nflowchart LR\n  A --> B\n```';
  // The inner three backticks do not close a four-backtick fence: still streaming.
  assert.match(chatMarkdownHtml(open), /data-complete="false"/);
  assert.match(chatMarkdownHtml(open + '\n~~~~'), /data-complete="false"/);
  assert.match(chatMarkdownHtml(open + '\n````'), /data-complete="true"/);
  assert.match(chatMarkdownHtml(open + '\n`````\n'), /data-complete="true"/);
  assert.match(chatMarkdownHtml('~~~mermaid\ngraph TD\n```'), /data-complete="false"/);
  // marked keeps a closing line that ends in a tab inside the code: the block is not closed.
  assert.match(chatMarkdownHtml('```mermaid\ngraph TD\n```\t'), /data-complete="false"/);
});

test('arrowPanDelta maps arrow keys to viewport pan steps and ignores other keys', () => {
  assert.deepEqual(arrowPanDelta('ArrowLeft'), { dx: ARROW_PAN_STEP_PX, dy: 0 });
  assert.deepEqual(arrowPanDelta('ArrowRight'), { dx: -ARROW_PAN_STEP_PX, dy: 0 });
  assert.deepEqual(arrowPanDelta('ArrowUp'), { dx: 0, dy: ARROW_PAN_STEP_PX });
  assert.deepEqual(arrowPanDelta('ArrowDown'), { dx: 0, dy: -ARROW_PAN_STEP_PX });
  assert.deepEqual(arrowPanDelta('ArrowRight', true), {
    dx: -ARROW_PAN_STEP_PX * ARROW_PAN_SHIFT_MULTIPLIER,
    dy: 0,
  });
  assert.equal(arrowPanDelta('Enter'), null);
  assert.equal(arrowPanDelta('Escape'), null);
});

class StubDomElement extends EventTarget {
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: StubDomElement[] = [];
  className = '';
  textContent = '';
  clientWidth = 800;
  clientHeight = 600;
  open = false;
  removed = false;
  constructor(readonly tagName: string) {
    super();
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  append(...nodes: StubDomElement[]): void {
    this.children.push(...nodes);
  }
  showModal(): void {
    this.open = true;
  }
  close(): void {
    this.open = false;
    this.dispatchEvent(new Event('close'));
  }
  remove(): void {
    this.removed = true;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight };
  }
  setPointerCapture(): void {}
}

function keyEvent(
  key: string,
  mods: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean } = {},
): Event {
  const event = new Event('keydown', { cancelable: true });
  Object.assign(event, {
    key,
    shiftKey: mods.shiftKey ?? false,
    ctrlKey: mods.ctrlKey ?? false,
    metaKey: mods.metaKey ?? false,
    altKey: mods.altKey ?? false,
  });
  return event;
}

function findTemplateHandler(
  rendered: unknown,
  marker: string,
  binding: string,
): (event: unknown) => void {
  const stack: unknown[] = [rendered];
  while (stack.length) {
    const next = stack.pop();
    if (Array.isArray(next)) {
      stack.push(...next);
      continue;
    }
    if (!next || typeof next !== 'object' || !('strings' in next) || !('values' in next)) continue;
    const strings: unknown = Reflect.get(next, 'strings');
    const values: unknown = Reflect.get(next, 'values');
    if (!Array.isArray(strings) || !Array.isArray(values)) continue;
    if (strings.join('').includes(marker)) {
      const index = strings.findIndex((chunk) => String(chunk).trimEnd().endsWith(binding));
      if (index >= 0 && typeof values[index] === 'function') {
        const fn = values[index];
        return (event) => Reflect.apply(fn, undefined, [event]);
      }
    }
    stack.push(...values);
  }
  throw new Error(`Template handler ${binding} not found for ${marker}`);
}

test('openMermaidDialog pans stage transform on Arrow and Shift+Arrow keydown and ignores modified keys', (t) => {
  const body = new StubDomElement('body');
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      body,
      createElement: (tag: string) => new StubDomElement(tag),
    },
  });
  t.after(() => {
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  });

  const dialog = openMermaidDialog({
    imageUrl: 'data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C/svg%3E',
    width: 400,
    height: 200,
  });
  const stubDialog = body.children[0];
  assert.ok(stubDialog && Object.is(dialog, stubDialog));
  const viewport = stubDialog.children[1];
  const stage = viewport?.children[0];
  assert.ok(stage);
  const parseTransform = (value: string) => {
    const match = /translate\((-?\d+(?:\.\d+)?)px,\s*(-?\d+(?:\.\d+)?)px\) scale\(([^)]+)\)/.exec(
      value,
    );
    assert.ok(match, `unexpected stage transform: ${value}`);
    return { x: Number(match[1]), y: Number(match[2]), scale: Number(match[3]) };
  };
  const initial = parseTransform(stage.style.transform ?? '');

  const right = keyEvent('ArrowRight');
  stubDialog.dispatchEvent(right);
  assert.equal(right.defaultPrevented, true);
  const afterRight = parseTransform(stage.style.transform ?? '');
  assert.equal(afterRight.x, initial.x - ARROW_PAN_STEP_PX);
  assert.equal(afterRight.y, initial.y);

  const shiftDown = keyEvent('ArrowDown', { shiftKey: true });
  stubDialog.dispatchEvent(shiftDown);
  assert.equal(shiftDown.defaultPrevented, true);
  const afterShiftDown = parseTransform(stage.style.transform ?? '');
  assert.equal(afterShiftDown.x, afterRight.x);
  assert.equal(afterShiftDown.y, afterRight.y - ARROW_PAN_STEP_PX * ARROW_PAN_SHIFT_MULTIPLIER);

  const ctrlLeft = keyEvent('ArrowLeft', { ctrlKey: true });
  stubDialog.dispatchEvent(ctrlLeft);
  assert.equal(ctrlLeft.defaultPrevented, false);
  assert.deepEqual(parseTransform(stage.style.transform ?? ''), afterShiftDown);

  const enter = keyEvent('Enter');
  stubDialog.dispatchEvent(enter);
  assert.equal(enter.defaultPrevented, false);
  assert.deepEqual(parseTransform(stage.style.transform ?? ''), afterShiftDown);
});

test('cm-mermaid-layout keeps parent and subagent timelines pinned at tail and preserves scrolled-up position', async (t) => {
  await import('lit');
  installFakeGateway(t, 'operator');
  const { NativeSessionView } = await import('./native-session-view.js');
  const { NativeSubagentTimelineView } = await import('./native-subagent-timeline.js');

  const session: NativeSessionInfo = {
    id: 'sess-mermaid',
    generation: 'g1',
    hostPid: 1,
    processStopped: false,
    runner: 'codex',
    nativeSessionId: 'native-mermaid',
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
    profileId: 'personal',
    cwd: '/workspace',
    executable: '/runner/codex',
    version: 'current',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
  };

  const parent = new NativeSessionView();
  Reflect.set(parent, 'selectedId', session.id);
  Reflect.set(parent, 'selectedNodeId', session.executionNodeId);
  Reflect.set(parent, 'session', session);
  Reflect.set(parent, 'caughtUp', true);
  const parentTemplate = parent.render();
  const parentScroll = findTemplateHandler(parentTemplate, 'data-parent-timeline', '@scroll=');
  const parentLayout = findTemplateHandler(
    parentTemplate,
    'data-parent-timeline',
    '@cm-mermaid-layout=',
  );
  const parentEl = { scrollTop: 120, scrollHeight: 900, clientHeight: 400 };
  parentLayout({ currentTarget: parentEl });
  assert.equal(parentEl.scrollTop, 900);

  parentEl.scrollTop = 50;
  parentScroll({ currentTarget: parentEl });
  parentEl.scrollHeight = 1300;
  parentLayout({ currentTarget: parentEl });
  assert.equal(parentEl.scrollTop, 50);

  const subagent = new NativeSubagentTimelineView();
  const subagentTemplate = subagent.render();
  const subagentScroll = findTemplateHandler(
    subagentTemplate,
    'data-testid="native-subagent-timeline"',
    '@scroll=',
  );
  const subagentLayout = findTemplateHandler(
    subagentTemplate,
    'data-testid="native-subagent-timeline"',
    '@cm-mermaid-layout=',
  );
  const subEl = { scrollTop: 100, scrollHeight: 900, clientHeight: 400 };
  subagentLayout({ currentTarget: subEl });
  assert.equal(subEl.scrollTop, 900);

  subEl.scrollTop = 40;
  subagentScroll({ currentTarget: subEl });
  subEl.scrollHeight = 1400;
  subagentLayout({ currentTarget: subEl });
  assert.equal(subEl.scrollTop, 40);
});
