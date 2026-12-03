import assert from 'node:assert/strict';
import test from 'node:test';

import { buildContextFillMetrics } from '@farmslot/protocol/client-cache';

import { litText } from '../../testing/lit-text.js';

import { renderContextFillPill, renderContextFillPopover } from './native-context-meter-ui.js';

test('renderContextFillPill hides cleanly when no metrics exist and renders tone + percentage when present', () => {
  assert.equal(
    litText(renderContextFillPill({ metrics: null, open: false, onToggle: () => {} })),
    '',
  );

  const metrics = buildContextFillMetrics({
    usedTokens: 84_000,
    contextWindowTokens: 200_000,
    source: 'reported',
  });
  const markup = litText(renderContextFillPill({ metrics, open: true, onToggle: () => {} }));
  assert.match(markup, /data-testid="native-context-meter-toggle"/);
  assert.match(markup, /data-tone=ok/);
  assert.match(markup, /aria-expanded=true/);
  assert.match(markup, /width:42%/);
  assert.match(markup, /42%/);
});

test('renderContextFillPopover renders breakdown, warning advice, Compact, and New session here', () => {
  const metrics = buildContextFillMetrics({
    usedTokens: 176_000,
    contextWindowTokens: 200_000,
    source: 'estimated',
    breakdown: {
      inputTokens: 40_000,
      cacheReadTokens: 130_000,
      outputTokens: 6_000,
      costUsd: 0.25,
    },
  });
  assert.equal(
    litText(
      renderContextFillPopover({
        open: false,
        metrics,
        canCompact: true,
        canNewSessionHere: true,
        onClose: () => {},
        onCompact: () => {},
        onNewSessionHere: () => {},
      }),
    ),
    '',
  );

  const openMarkup = litText(
    renderContextFillPopover({
      open: true,
      metrics,
      canCompact: true,
      canNewSessionHere: true,
      onClose: () => {},
      onCompact: () => {},
      onNewSessionHere: () => {},
    }),
  );
  assert.match(openMarkup, /data-testid="native-context-meter-popover"/);
  assert.match(openMarkup, /data-tone=critical/);
  assert.match(openMarkup, /176k \/ 200k · 88%/);
  assert.match(openMarkup, /In 40k · Cached 130k · Out 6k · \$0\.25/);
  assert.match(openMarkup, /Context is nearly full/);
  assert.match(openMarkup, /data-testid="native-context-compact"/);
  assert.match(openMarkup, /Compact summary/);
  assert.match(openMarkup, /data-testid="native-context-new-session"/);
  assert.match(openMarkup, /New session here/);

  const workerMarkup = litText(
    renderContextFillPopover({
      open: true,
      metrics,
      canCompact: false,
      canNewSessionHere: false,
      onClose: () => {},
      onCompact: () => {},
      onNewSessionHere: () => {},
    }),
  );
  assert.match(workerMarkup, /data-testid="native-context-compact"/);
  assert.doesNotMatch(workerMarkup, /data-testid="native-context-new-session"/);
});
