import assert from 'node:assert/strict';
import test from 'node:test';

import { sanitizeHtml } from '../../utils/safe-html.js';

import { mermaidLoadsResources } from './mermaid-guard.js';

test('mermaid sources that would load a resource while drawing are refused', () => {
  for (const source of [
    'flowchart LR\n  A@{ img: "http://127.0.0.1:9/probe.png", label: "logo" }',
    'flowchart LR\n  A@{ shape: image, label: "x" }',
    'sequenceDiagram\n  participant a\n  properties a: {"icon": "https://example.com/i.png"}',
    'flowchart LR\n  A --> B\n  style A fill:url(https://example.com/x.svg#p)',
    '%%{init: {"themeCSS": "* { background: url(//example.com/p) }"}}%%\nflowchart LR\n  A --> B',
    'flowchart LR\n  A["<img src=https://example.com/p.png>"]',
    'flowchart LR\n  A["<svg><image href=x></image></svg>"]',
    'flowchart LR\n  A["<IMG SRC=x>"]',
    '%%{init: {"themeCSS": "@import \'https://example.com/a.css\';"}}%%\ngraph TD\n  A',
    'flowchart LR\n  A@{ "img": "http://127.0.0.1:8871/probe.png" }',
    "flowchart LR\n  A@{ 'img': 'http://127.0.0.1:8871/probe.png' }",
    'flowchart LR\n  A@{ "shape": image }',
    'flowchart LR\n  A@{ "\\x69mg": "http://127.0.0.1:8871/probe.png" }',
    'flowchart LR\n  A@{ label: "}", "\\u0069mg": "http://127.0.0.1:8871/probe.png" }',
    'flowchart LR\n  A@{ icon: "fa:user", label: "x" }',
    'sequenceDiagram\n  participant a\n  properties a: {"\\u0069con": "https://example.com/i.png"}',
    'sequenceDiagram\n  participant a\n  properties a: {"class": "x", "icon": "https://example.com/i.png"}',
    'flowchart LR\n  A@{ label: &k img, *k : "http://127.0.0.1:8871/probe.png" }',
    'flowchart LR\n  A@{ [img]: "http://127.0.0.1:8871/probe.png" }',
    'flowchart LR\n  A@{ ? img : "http://127.0.0.1:8871/probe.png" }',
    'flowchart LR\n  A@{ label: "a } b", "\\x69mg": "http://127.0.0.1:8871/probe.png" }',
    'flowchart LR\n  A@{ shape: rect, label: "x"',
    'flowchart LR\n  A@{ shape: rect }\n  B@{ "img" : "http://127.0.0.1:8871/probe.png" }',
  ])
    assert.equal(mermaidLoadsResources(source), true, source);
});

test('ordinary diagrams, links included, are drawn', () => {
  for (const source of [
    'flowchart LR\n  Q[Queue] --> S{Slot free?}\n  S -- yes --> R[Run]',
    'sequenceDiagram\n  A->>B: hello\n  link A: Dashboard @ https://example.com/dash',
    'flowchart LR\n  A --> B\n  click A href "https://example.com" _blank',
    'stateDiagram-v2\n  [*] --> Idle\n  Idle --> Busy',
    'classDiagram\n  class Slot {\n    +string id\n  }',
    'erDiagram\n  RUN ||--o{ SLOT : uses',
    'gantt\n  title Plan\n  section A\n  Task :a1, 2026-01-01, 3d',
    'mindmap\n  root((farm))\n    slots\n      ::icon(fa fa-book)',
    'flowchart LR\n  A --> B\n  classDef hot fill:#f96,stroke:#333',
    'sequenceDiagram\n  A->>B: Set icon: refresh',
    'flowchart LR\n  A@{ shape: rect, label: "Clear icon cache" }',
    'flowchart LR\n  A@{ shape: rect }\n  %% C:\\temp\\foo',
    'flowchart LR\n  A@{ label: "a } b" }\n  %% C:\\temp\\img: x',
    'flowchart LR\n  A@{ shape: rect, label: "2 * 3 & img: y" }',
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
