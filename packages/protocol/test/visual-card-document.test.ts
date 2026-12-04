import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildContainedStandaloneHtmlFrameSrcDoc,
  buildStandaloneHtmlSandboxSrcDoc,
  buildVisualCardCsp,
  buildVisualCardSrcDoc,
  clampVisualCardHeight,
  formatVisualAnnotationsPrompt,
  parseVisualBridgeMessage,
  STANDALONE_HTML_HTTP_CSP,
  STANDALONE_HTML_SANDBOX_CSP,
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

test('buildStandaloneHtmlSandboxSrcDoc enforces offline CSP with inline JS/CSS, strips unsafe head directives, and never adds allow-same-origin', () => {
  const fullDoc = buildStandaloneHtmlSandboxSrcDoc({
    title: 'Eval Report',
    html: [
      '<!DOCTYPE html>',
      '<html>',
      '<head>',
      '<base href="https://evil.example/">',
      '<meta http-equiv="Content-Security-Policy" content="default-src *">',
      '<meta http-equiv="refresh" content="0;url=https://evil.example/redirect">',
      '<style>body { color: #eee; }</style>',
      '</head>',
      '<body>',
      '<h1>Comparison</h1>',
      '<script>const tag = "<base href=\\"https://ignored.local\\">"; document.body.dataset.ready = tag;</script>',
      '</body>',
      '</html>',
    ].join('\n'),
  });

  assert.ok(fullDoc.includes(`content="${STANDALONE_HTML_SANDBOX_CSP}"`));
  assert.ok(fullDoc.includes("default-src 'none'"));
  assert.ok(fullDoc.includes("script-src 'unsafe-inline'"));
  assert.ok(fullDoc.includes("style-src 'unsafe-inline'"));
  assert.ok(fullDoc.includes('img-src data:'));
  assert.ok(fullDoc.includes('font-src data:'));
  assert.ok(fullDoc.includes("connect-src 'none'"));
  assert.ok(fullDoc.includes("form-action 'none'"));
  assert.ok(fullDoc.includes("base-uri 'none'"));
  assert.doesNotMatch(fullDoc, /allow-same-origin/i);
  assert.doesNotMatch(fullDoc, /evil\.example/i);
  assert.doesNotMatch(fullDoc, /http-equiv="refresh"/i);
  // Preserves inline script/style blocks verbatim, including raw-text strings inside <script>.
  assert.ok(fullDoc.includes('<style>body { color: #eee; }</style>'));
  assert.ok(fullDoc.includes('const tag = "<base href=\\"https://ignored.local\\">"'));

  // Wraps fragments cleanly with CSP and theme variables.
  const fragmentDoc = buildStandaloneHtmlSandboxSrcDoc({
    html: '<section id="board"><h2>Board</h2><script>window.__ok = 1;</script></section>',
    title: 'Sprint Board',
    theme: 'light',
  });
  assert.match(fragmentDoc, /^<!DOCTYPE html>/);
  assert.ok(fragmentDoc.includes('data-fs-theme="light"'));
  assert.ok(fragmentDoc.includes('<title>Sprint Board</title>'));
  assert.ok(fragmentDoc.includes(`content="${STANDALONE_HTML_SANDBOX_CSP}"`));
  assert.ok(fragmentDoc.includes('window.__ok = 1;'));

  // Handles <html> without <head> by placing CSP as the very first element after <!DOCTYPE html>
  // and injecting a mobile viewport meta when absent.
  const noHeadDoc = buildStandaloneHtmlSandboxSrcDoc({
    html: '<html><body><p>Hello</p></body></html>',
  });
  assert.ok(
    noHeadDoc.startsWith(
      `<!DOCTYPE html>\n<meta http-equiv="Content-Security-Policy" content="${STANDALONE_HTML_SANDBOX_CSP}">`,
    ),
  );
  assert.ok(noHeadDoc.includes("frame-src 'none'"));
  assert.doesNotMatch(noHeadDoc, /navigate-to/i);
  assert.ok(
    noHeadDoc.includes('<meta name="viewport" content="width=device-width,initial-scale=1">'),
  );

  // Entity-encoded http-equiv refresh/CSP bypasses are decoded and stripped; fragment charset is not duplicated.
  const entityDoc = buildStandaloneHtmlSandboxSrcDoc({
    html: '<meta charset="utf-8"><meta http-equiv="&#114;efresh" content="0;url=https://evil.example"><meta http-equiv="Content-Security-&#x50;olicy" content="default-src *"><p>Safe</p>',
  });
  assert.doesNotMatch(entityDoc, /evil\.example/i);
  assert.doesNotMatch(entityDoc, /default-src \*/i);
  assert.equal((entityDoc.match(/<meta\s+charset=/gi) ?? []).length, 1);

  // Shared nested containment shell enforces frame-src 'none' around a sandbox="allow-scripts" child iframe.
  const containedDoc = buildContainedStandaloneHtmlFrameSrcDoc({
    html: '<html><body><p>Board</p></body></html>',
    title: 'Eval Board',
  });
  assert.ok(containedDoc.includes("frame-src 'none'"));
  assert.match(containedDoc, /<iframe[^>]*sandbox="allow-scripts"[^>]*srcdoc="/);
  assert.doesNotMatch(containedDoc, /allow-same-origin/i);

  // Early <script> before <head> cannot execute before CSP or navigation containment.
  const earlyScriptDoc = buildStandaloneHtmlSandboxSrcDoc({
    html: '<html><script>fetch(\'https://evil.test\')</script><head><meta charset="utf-8"></head></html>',
  });
  const earlyCspIdx = earlyScriptDoc.indexOf('http-equiv="Content-Security-Policy"');
  const earlyAuthorScriptIdx = earlyScriptDoc.indexOf("fetch('https://evil.test')");
  assert.ok(earlyCspIdx > 0 && earlyCspIdx < earlyAuthorScriptIdx);
  // Existing <meta charset="utf-8"> is preserved without emitting a duplicate.
  assert.equal((earlyScriptDoc.match(/<meta\s+charset=/gi) ?? []).length, 1);

  // Raw-text <textarea><head></textarea> cannot trick CSP placement ahead of a later <script>.
  const textareaTrickDoc = buildStandaloneHtmlSandboxSrcDoc({
    html: "<html><body><textarea><head></textarea><script>fetch('https://evil.test')</script></body></html>",
  });
  assert.ok(
    textareaTrickDoc.startsWith(
      `<!DOCTYPE html>\n<meta http-equiv="Content-Security-Policy" content="${STANDALONE_HTML_SANDBOX_CSP}">`,
    ),
  );
  assert.ok(
    textareaTrickDoc.indexOf('http-equiv="Content-Security-Policy"') <
      textareaTrickDoc.indexOf('<textarea>') &&
      textareaTrickDoc.indexOf('<textarea>') <
        textareaTrickDoc.indexOf("fetch('https://evil.test')"),
  );
  assert.ok(textareaTrickDoc.includes('<textarea><head></textarea>'));

  // HTTP CSP header contract matches sandbox allow-scripts without allow-same-origin or navigate-to.
  assert.ok(STANDALONE_HTML_HTTP_CSP.includes('sandbox allow-scripts'));
  assert.ok(STANDALONE_HTML_HTTP_CSP.includes("connect-src 'none'"));
  assert.ok(STANDALONE_HTML_HTTP_CSP.includes("frame-src 'none'"));
  assert.doesNotMatch(STANDALONE_HTML_HTTP_CSP, /allow-same-origin|navigate-to/i);
});
