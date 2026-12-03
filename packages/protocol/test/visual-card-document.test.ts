import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildVisualCardCsp,
  buildVisualCardSrcDoc,
  clampVisualCardHeight,
  formatVisualAnnotationsPrompt,
  parseVisualBridgeMessage,
  summarizeVisualAnnotations,
} from '../src/visual-card-document.js';

const EXPECTED_THEME_VARS = [
  '--fs-bg',
  '--fs-surface',
  '--fs-surface-2',
  '--fs-text',
  '--fs-muted',
  '--fs-border',
  '--fs-accent',
  '--fs-success',
  '--fs-warning',
  '--fs-danger',
] as const;

test('buildVisualCardSrcDoc injects nonce-locked offline CSP, theme tokens, and Lavish annotation bridge', () => {
  const nonce = '0123456789abcdef0123456789abcdef';
  const darkDoc = buildVisualCardSrcDoc({
    html: '<div id="flow"><svg viewBox="0 0 100 40"><rect width="100" height="40"/></svg></div>',
    theme: 'dark',
    cardId: 'card-1',
    annotatable: true,
    nonce,
  });

  assert.match(darkDoc, /^<!DOCTYPE html>/);
  assert.ok(darkDoc.includes(`content="${buildVisualCardCsp(nonce)}"`));
  assert.ok(darkDoc.includes("default-src 'none'"));
  assert.ok(darkDoc.includes("base-uri 'none'"));
  assert.ok(darkDoc.includes("form-action 'none'"));
  assert.ok(darkDoc.includes("style-src 'unsafe-inline'"));
  assert.ok(darkDoc.includes(`script-src 'nonce-${nonce}'`));
  assert.doesNotMatch(darkDoc, /script-src[^;]*unsafe-inline/i);
  assert.ok(darkDoc.includes(`<script nonce="${nonce}">`));
  assert.ok(darkDoc.includes('img-src data:'));
  assert.ok(darkDoc.includes('font-src data:'));
  assert.ok(darkDoc.includes('data-fs-theme="dark"'));
  for (const token of EXPECTED_THEME_VARS) {
    assert.ok(darkDoc.includes(`${token}:`), `expected dark theme token ${token}`);
  }
  assert.ok(darkDoc.includes('ResizeObserver'));
  assert.ok(darkDoc.includes('isUniqueSelector'));
  assert.ok(darkDoc.includes('farmslot-visual:set-annotate'));
  assert.ok(darkDoc.includes('farmslot-visual:height'));
  assert.ok(darkDoc.includes('farmslot-visual:select'));
  assert.ok(darkDoc.includes('window.ReactNativeWebView'));
  assert.ok(darkDoc.includes('window.parent.postMessage'));
  // Measure only #__fs-visual-root so collapsing content can shrink the outer frame.
  assert.doesNotMatch(darkDoc, /docEl\.scrollHeight/);
  assert.doesNotMatch(darkDoc, /#__fs-visual-root\s*\{[^}]*min-height:\s*100%/);
  assert.ok(darkDoc.includes('<div id="__fs-visual-root"><div id="flow">'));

  const lightDoc = buildVisualCardSrcDoc({
    html: '<p>Light mode explainer</p>',
    theme: 'light',
    cardId: 'card-light',
    annotatable: false,
  });
  assert.ok(lightDoc.includes('data-fs-theme="light"'));
  assert.ok(lightDoc.includes('color-scheme: light'));
  assert.ok(lightDoc.includes('var ANNOTATABLE = false;'));
  for (const token of EXPECTED_THEME_VARS) {
    assert.ok(lightDoc.includes(`${token}:`), `expected light theme token ${token}`);
  }
});

test('buildVisualCardSrcDoc strips authored scripts, inline handlers, meta/base tags, and external links while keeping safe fragments', () => {
  const doc = buildVisualCardSrcDoc({
    html: [
      '<!DOCTYPE html>',
      '<html>',
      '<head>',
      '<meta http-equiv="refresh" content="0;url=https://evil.example">',
      '<me<meta name="x">ta http-equiv="Content-Security-Policy" content="default-src *">',
      '<base href="https://evil.example/">',
      '<style>.diagram { display: grid; }</style>',
      '</head>',
      '<body>',
      '<script>window.parent.postMessage({ type: "farmslot-visual:select" }, "*");</script>',
      '<sc<script>x</script>ript>alert(1)</script>',
      '<section class="diagram" onclick="alert(2)">',
      '<a title="x > y" href="https://evil.example/phish" target="_top">External</a>',
      '<a href="#section-2">Jump locally</a>',
      '<iframe src="https://evil.example/embed"></iframe>',
      '<area shape="rect" coords="0,0,10,10" href="https://evil.example/area">',
      '<form action="https://evil.example/post"><button formaction="https://evil.example">Go</button></form>',
      '<svg><textPath href="#p">SVG label</textPath></svg>',
      '<h3 id="section-2">Pipeline</h3>',
      '</section>',
      '</body>',
      '</html>',
    ].join('\n'),
    theme: 'dark',
    cardId: 'card</script><script>alert(1)</script>',
  });

  // Only our 3 trusted meta tags (charset, viewport, CSP) and 1 trusted bridge script may exist.
  const metaMatches = doc.match(/<meta\b/gi) ?? [];
  assert.equal(metaMatches.length, 3);
  const scriptMatches = doc.match(/<script\b/gi) ?? [];
  assert.equal(scriptMatches.length, 1);
  assert.doesNotMatch(doc, /evil\.example/i);
  assert.doesNotMatch(doc, /<base\b/i);
  assert.doesNotMatch(doc, /\bonclick=/i);
  assert.doesNotMatch(doc, /\btarget=/i);
  assert.doesNotMatch(doc, /\bformaction=/i);
  assert.doesNotMatch(doc, /\baction=/i);
  assert.doesNotMatch(doc, /<iframe\b/i);
  assert.doesNotMatch(doc, /<area\b/i);
  assert.ok(doc.includes('<a href="#section-2">Jump locally</a>'));
  assert.ok(doc.includes('<textPath href="#p">SVG label</textPath>'));
  assert.ok(doc.includes('scrollToFragment'));
  assert.ok(doc.includes('draftPin'));
  assert.ok(doc.includes('<style>.diagram { display: grid; }</style>'));
  // Escaped cardId cannot close the script block.
  assert.ok(doc.includes('\\u003c/script\\u003e'));
  assert.doesNotMatch(doc, /var CARD_ID = ".*<\/script>/);
});

test('parseVisualBridgeMessage validates both object and JSON-string payloads and rejects invalid frames', () => {
  assert.deepEqual(
    parseVisualBridgeMessage({ type: 'farmslot-visual:height', cardId: 'c1', height: 412.4 }),
    { type: 'farmslot-visual:height', cardId: 'c1', height: 413 },
  );

  const longText = 'A'.repeat(160);
  const parsedSelect = parseVisualBridgeMessage(
    JSON.stringify({
      type: 'farmslot-visual:select',
      cardId: 'c1',
      selector: '#step-2 > textPath',
      tagName: 'textPath',
      textSnippet: `  hello\n\tworld ${longText}  `,
    }),
  );
  assert.ok(parsedSelect && parsedSelect.type === 'farmslot-visual:select');
  assert.equal(parsedSelect.cardId, 'c1');
  assert.equal(parsedSelect.selector, '#step-2 > textPath');
  assert.equal(parsedSelect.tagName, 'textPath');
  assert.equal(parsedSelect.textSnippet.length, 120);
  assert.ok(parsedSelect.textSnippet.endsWith('…'));

  // Reject invalid / spoofed / malformed messages.
  assert.equal(parseVisualBridgeMessage(null), null);
  assert.equal(parseVisualBridgeMessage('not-json'), null);
  assert.equal(parseVisualBridgeMessage({ type: 'other', cardId: 'c1' }), null);
  assert.equal(
    parseVisualBridgeMessage({ type: 'farmslot-visual:height', cardId: '', height: 300 }),
    null,
  );
  assert.equal(
    parseVisualBridgeMessage({ type: 'farmslot-visual:height', cardId: 'c1', height: 0 }),
    null,
  );
  assert.equal(
    parseVisualBridgeMessage({ type: 'farmslot-visual:height', cardId: 'c1', height: Number.NaN }),
    null,
  );
  assert.equal(
    parseVisualBridgeMessage({
      type: 'farmslot-visual:select',
      cardId: 'c1',
      selector: '',
      tagName: 'div',
    }),
    null,
  );
  assert.equal(
    parseVisualBridgeMessage({
      type: 'farmslot-visual:select',
      cardId: 'c1',
      selector: '#a',
      tagName: '',
    }),
    null,
  );
});

test('clampVisualCardHeight bounds heights cleanly and falls back on non-finite input', () => {
  assert.equal(clampVisualCardHeight(50), 180);
  assert.equal(clampVisualCardHeight(420.6), 421);
  assert.equal(clampVisualCardHeight(1200), 720);
  assert.equal(clampVisualCardHeight(Number.NaN), 360);
});

test('formatVisualAnnotationsPrompt and summarizeVisualAnnotations produce canonical structured feedback', () => {
  const annotations = [
    {
      selector: '#gateway-node',
      tagName: 'div',
      textSnippet: 'Gateway WS Hub',
      note: 'Split retry queue out from the WS hub box.',
    },
    {
      selector: '[data-testid="step-2"]',
      note: 'Add latency budget here.\nTarget < 150ms.',
    },
  ];

  const prompt = formatVisualAnnotationsPrompt({
    title: 'Gateway Dispatch Flow\nIgnored Break',
    annotations,
  });

  assert.equal(
    prompt,
    [
      'Visual feedback — Gateway Dispatch Flow Ignored Break',
      '',
      '1. `#gateway-node` (div) — "Gateway WS Hub"',
      '   Note: Split retry queue out from the WS hub box.',
      '2. `[data-testid="step-2"]`',
      '   Note: Add latency budget here.',
      '   Target < 150ms.',
    ].join('\n'),
  );

  assert.equal(summarizeVisualAnnotations(annotations), '2 annotations');
  assert.equal(summarizeVisualAnnotations([annotations[0]!]), '1 annotation');
  assert.equal(summarizeVisualAnnotations([]), 'Visual feedback sent');
  assert.equal(
    formatVisualAnnotationsPrompt({ title: 'Empty', annotations: [] }),
    'Visual feedback — Empty',
  );
});
