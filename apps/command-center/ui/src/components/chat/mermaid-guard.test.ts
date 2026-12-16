import assert from 'node:assert/strict';
import test from 'node:test';

import mermaid from 'mermaid';

import { sanitizeHtml } from '../../utils/safe-html.js';

import { diagramLoadsResources, mermaidLoadsResources } from './mermaid-guard.js';

const PROBE = 'http://127.0.0.1:8871/probe.png';
// Registers the diagram types, with the strict level the chat element uses.
mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
/** Both checks, in the order a diagram meets them: the text first, then mermaid's parse. */
const refused = async (source: string) =>
  mermaidLoadsResources(source) ||
  diagramLoadsResources(await mermaid.mermaidAPI.getDiagramFromText(source));

test('properties statements, CSS loads and loading tags are refused before mermaid loads', () => {
  for (const source of [
    `sequenceDiagram\n  participant a\n  properties a: {"icon": "${PROBE}"}`,
    `sequenceDiagram\n  participant a; properties a: {"icon": "${PROBE}"}`,
    `sequenceDiagram\n  participant a; properties a: {"\\u0069con": "${PROBE}"}`,
    'flowchart LR\n  A --> B\n  style A fill:url(https://example.com/x.svg#p)',
    '%%{init: {"themeCSS": "* { background: url(//example.com/p) }"}}%%\nflowchart LR\n  A --> B',
    '%%{init: {"themeCSS": "@import \'https://example.com/a.css\';"}}%%\ngraph TD\n  A',
    'flowchart LR\n  A["<img src=https://example.com/p.png>"]',
    'flowchart LR\n  A["<svg><image href=x></image></svg>"]',
  ])
    assert.equal(mermaidLoadsResources(source), true, source);
});

test('shape data naming an image or icon is refused as mermaid parsed it', async () => {
  for (const source of [
    `flowchart LR\n  A@{ img: "${PROBE}", label: "logo" }`,
    `flowchart LR\n  A@{ "img": "${PROBE}" }`,
    `flowchart LR\n  A@{ 'img': '${PROBE}' }`,
    `flowchart LR\n  A@{ "\\x69mg": "${PROBE}" }`,
    `flowchart LR\n  A@{ label: "}", "\\u0069mg": "${PROBE}" }`,
    `flowchart LR\n  A@{ label: &k img, *k : "${PROBE}" }`,
    `flowchart LR\n  A@{ [img]: "${PROBE}" }`,
    `flowchart LR\n  A@{ ? img : "${PROBE}" }`,
    'flowchart LR\n  A@{ icon: "fa:user", label: "x" }',
  ])
    assert.equal(await refused(source), true, source);
});

test('actor properties, kanban icons and C4 sprites are refused from the parsed database', () => {
  // Node has no DOMPurify hooks, so mermaid cannot fill these in here; the browser proof does.
  const actors = (properties: object) => ({
    db: { getActors: () => new Map([['a', { properties }]]) },
  });
  assert.equal(diagramLoadsResources(actors({ icon: PROBE })), true);
  assert.equal(diagramLoadsResources(actors({ img: PROBE })), true);
  assert.equal(diagramLoadsResources(actors({ class: 'x' })), false);
  const nodes = [{ id: 't1', icon: PROBE }];
  assert.equal(diagramLoadsResources({ db: { getData: () => ({ nodes }) } }), true);
  const shapes = [{ alias: 'p', sprite: PROBE }];
  assert.equal(diagramLoadsResources({ db: { getC4ShapeArray: () => shapes } }), true);
  assert.equal(diagramLoadsResources({}), false);
});

test('ordinary diagrams, links and literal @{ text included, are drawn', async () => {
  for (const source of [
    // Node and edge labels need DOMPurify hooks Node lacks; the browser proof draws them.
    'flowchart LR\n  Q --> S --> R',
    'sequenceDiagram\n  A->>B: hello\n  link A: Dashboard @ https://example.com/dash',
    'flowchart LR\n  A --> B\n  click A href "https://example.com" _blank',
    'flowchart LR\n  A --> B\n  classDef hot fill:#f96,stroke:#333',
    'sequenceDiagram\n  A->>B: Set icon: refresh',
    'sequenceDiagram\n  A->>B: Start PowerShell hashtable with @{',
    'flowchart LR\n  A-->B\n  %% Start PowerShell hashtable with @{',
    'flowchart LR\n  A@{ shape: rect, label: "Clear icon cache" }',
    'flowchart LR\n  A@{ shape: rect }\n  %% C:\\temp\\foo',
    'flowchart LR\n  A@{ shape: rect, label: "2 * 3 & img: y" }',
  ])
    assert.equal(await refused(source), false, source);
});

test('the SVG policy a diagram is sanitized with drops image and feImage, and nothing else', () => {
  // Node has no DOM, so this is safe-html's headless path; the browser path maps to FORBID_TAGS.
  const svg =
    '<svg><image href="x"/><rect width="10"/><image>bad</image><filter><feImage href="http://x/y"></feImage></filter></svg>';
  const kept = sanitizeHtml(svg, { forbidTags: ['image', 'feimage'] });
  assert.match(kept, /<rect width="10"\/>/);
  assert.doesNotMatch(kept, /<image|<feimage|bad|http/i);
  assert.match(sanitizeHtml(svg), /<image/);
});
