import assert from 'node:assert/strict';
import test from 'node:test';

import { chatMarkdownHtml } from '../../utils/markdown.js';

import {
  ARROW_PAN_SHIFT_MULTIPLIER,
  ARROW_PAN_STEP_PX,
  arrowPanDelta,
  fitScale,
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
