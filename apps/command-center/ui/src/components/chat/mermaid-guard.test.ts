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

test('CSS loads and loading tags are refused before mermaid loads', () => {
  for (const source of [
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

test('ordinary diagrams, links and literal @{ text included, are drawn', async () => {
  for (const source of [
    'flowchart LR\n  Q --> S --> R',
    'sequenceDiagram\n  A->>B: hello\n  link A: Dashboard @ https://example.com/dash',
    'flowchart LR\n  A --> B\n  click A href "https://example.com" _blank',
    'flowchart LR\n  A --> B\n  classDef hot fill:#f96,stroke:#333',
    'sequenceDiagram\n  A->>B: Set icon: refresh',
    'sequenceDiagram\n  A->>B: Start PowerShell hashtable with @{',
    'flowchart LR\n  A-->B\n  %% Start PowerShell hashtable with @{',
    'flowchart LR\n  A@{ shape: rect, label: "Clear icon cache" }',
    'flowchart LR\n  A@{ shape: rect }\n  %% C:\\temp\\foo',
    'flowchart LR\n  A --> B\n  %% Update theme; properties: icon, color, and label',
    'erDiagram\n  RUN ||--o{ SLOT : uses',
  ])
    assert.equal(await refused(source), false, source);
  // These need DOMPurify hooks Node lacks: text check here, mermaid's parse in the browser proof.
  for (const source of [
    'flowchart LR\n  A["Update theme; properties: icon, color, and label"]',
    'mindmap\n  root((farm))\n    slots\n      ::icon(fa fa-book)',
    'stateDiagram-v2\n  [*] --> Idle\n  Idle --> Busy',
    'classDiagram\n  class Slot {\n    +string id\n  }',
    'gantt\n  title Plan\n  section A\n  Task :a1, 2026-01-01, 3d',
  ])
    assert.equal(mermaidLoadsResources(source), false, source);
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
