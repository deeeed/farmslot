import assert from 'node:assert/strict';
import test from 'node:test';

import { deriveNativeSessionAnalytics, type NativeSessionEvent } from '@farmslot/protocol';
import { buildContextFillMetrics } from '@farmslot/protocol/client-cache';

import { litText } from '../../testing/lit-text.js';

import { renderContextFillPill, renderContextFillPopover } from './native-context-meter-ui.js';
import { renderEarlierHistoryBanner } from './native-history-banner-ui.js';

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

test('renderContextFillPill and renderContextFillPopover display live session cost, cache, tokens, compactions, and subagents', () => {
  const events: NativeSessionEvent[] = [
    {
      sessionId: 's1',
      sequence: 1,
      generation: 'g1',
      at: '2026-12-07T00:00:01.000Z',
      type: 'turn.usage',
      commandId: 'c1',
      usage: {
        inputTokens: 20_000,
        outputTokens: 4_000,
        cacheReadTokens: 160_000,
        costUsd: 0.48,
      },
    },
    {
      sessionId: 's1',
      sequence: 2,
      generation: 'g1',
      at: '2026-12-07T00:00:02.000Z',
      type: 'tool.started',
      nativeId: 'sa-1',
      tool: { name: 'Agent', title: 'Audit API routes' },
    },
    {
      sessionId: 's1',
      sequence: 3,
      generation: 'g1',
      at: '2026-12-07T00:00:05.000Z',
      type: 'tool.completed',
      nativeId: 'sa-1',
      tool: { name: 'Agent', status: 'completed' },
    },
  ];
  const analytics = deriveNativeSessionAnalytics({
    session: {
      runner: 'pi',
      model: 'claude-sonnet-4-6',
      contextCompactions: [
        {
          operationId: 'op1',
          lineageId: 'lin1',
          packetDigest: 'd1',
          nativeSessionId: 'ns1',
          focusSha256: 'f1',
          status: 'confirmed',
          requestedAt: '2026-12-07T00:01:00.000Z',
          evidence: {
            nativeSessionId: 'ns1',
            boundaryId: 'b1',
            completedAt: '2026-12-07T00:01:02.000Z',
            preTokens: 160_000,
            postTokens: 48_000,
          },
        },
      ],
    },
    events,
  });
  const metrics = buildContextFillMetrics({
    usedTokens: 84_000,
    contextWindowTokens: 200_000,
    source: 'reported',
  });

  const combinedPill = litText(
    renderContextFillPill({ metrics, analytics, open: false, onToggle: () => {} }),
  );
  assert.match(combinedPill, /42% · \$0\.48/);

  // Works even before context window fill is known.
  const analyticsOnlyPill = litText(
    renderContextFillPill({ metrics: null, analytics, open: false, onToggle: () => {} }),
  );
  assert.match(analyticsOnlyPill, /184k · \$0\.48/);

  const popover = litText(
    renderContextFillPopover({
      open: true,
      metrics,
      analytics,
      canCompact: true,
      canNewSessionHere: true,
      onClose: () => {},
      onCompact: () => {},
      onNewSessionHere: () => {},
    }),
  );
  assert.match(popover, /data-testid="native-analytics-cost"/);
  assert.match(popover, /\$0\.48/);
  assert.match(popover, /data-testid="native-analytics-cache"/);
  assert.match(popover, /89% cache/);
  assert.match(popover, /data-testid="native-analytics-tokens"/);
  assert.match(popover, /data-testid="native-analytics-compactions"/);
  assert.match(popover, /1 compaction · 112k tokens reclaimed/);
  assert.match(popover, /data-testid="native-analytics-subagents"/);
  assert.match(popover, /usage not reported by runner/);
  assert.match(popover, /Audit API routes/);
});

test('on-demand Session Inspector exposes lifetime lane stats and unobtrusive trigger even without token usage', () => {
  const analytics = deriveNativeSessionAnalytics({
    session: { runner: 'codex', model: 'gpt-5.4' },
    events: [
      {
        sessionId: 's2',
        sequence: 1,
        generation: 'g1',
        at: '2026-12-08T00:00:01.000Z',
        type: 'command.submitted',
        commandId: 'c1',
        text: 'First prompt',
      },
      {
        sessionId: 's2',
        sequence: 2,
        generation: 'g1',
        at: '2026-12-08T00:00:02.000Z',
        type: 'text.delta',
        commandId: 'c1',
        text: 'First reply',
      },
      {
        sessionId: 's2',
        sequence: 3,
        generation: 'g1',
        at: '2026-12-08T00:00:03.000Z',
        type: 'turn.completed',
        commandId: 'c1',
        status: 'completed',
      },
    ],
  });

  // Main header bar stays clean (no turn/compaction counters in pill), while exposing a compact Stats trigger.
  const pill = litText(
    renderContextFillPill({
      metrics: null,
      analytics,
      historyWindow: {
        scopeStart: 0,
        earliestLoadedSequence: 201,
        totalEvents: 500,
        windowed: true,
        loadingEarlier: false,
      },
      open: false,
      onToggle: () => {},
    }),
  );
  assert.match(pill, /data-testid="native-context-meter-toggle"/);
  assert.match(pill, />Stats</);
  assert.doesNotMatch(pill, /turns|compaction/i);

  // Clicking opens the on-demand popover with Lifetime lane stats (including Total compactions = 0).
  const popover = litText(
    renderContextFillPopover({
      open: true,
      metrics: null,
      analytics,
      historyWindow: {
        scopeStart: 0,
        earliestLoadedSequence: 201,
        totalEvents: 500,
        windowed: true,
        loadingEarlier: false,
      },
      canCompact: true,
      canNewSessionHere: false,
      onClose: () => {},
      onCompact: () => {},
      onNewSessionHere: () => {},
    }),
  );
  assert.match(popover, /data-testid="native-analytics-lifetime"/);
  assert.match(popover, /Lifetime lane stats/);
  assert.match(popover, /Total turns/);
  assert.match(popover, /data-testid="native-inspector-total-turns">1</);
  assert.match(popover, /Total compactions/);
  assert.match(popover, /data-testid="native-inspector-total-compactions">\s*0\s*</);
  assert.match(popover, /1 user · 1 assistant/);
  assert.match(popover, /showing from #201 of 500/);

  const fullHistoryPopover = litText(
    renderContextFillPopover({
      open: true,
      metrics: null,
      analytics,
      historyWindow: {
        scopeStart: 0,
        earliestLoadedSequence: 1,
        totalEvents: 3,
        windowed: false,
        loadingEarlier: false,
      },
      canCompact: true,
      canNewSessionHere: false,
      onClose: () => {},
      onCompact: () => {},
      onNewSessionHere: () => {},
    }),
  );
  assert.match(fullHistoryPopover, /full history loaded/);
});

test('renderEarlierHistoryBanner renders inline Load earlier / Jump to start controls only when windowed', () => {
  assert.equal(
    litText(
      renderEarlierHistoryBanner({
        historyWindow: {
          scopeStart: 0,
          earliestLoadedSequence: 1,
          totalEvents: 50,
          windowed: false,
          loadingEarlier: false,
        },
        onLoadEarlier: () => {},
        onJumpToStart: () => {},
      }),
    ),
    '',
  );

  const windowed = litText(
    renderEarlierHistoryBanner({
      historyWindow: {
        scopeStart: 0,
        earliestLoadedSequence: 401,
        totalEvents: 820,
        windowed: true,
        loadingEarlier: false,
      },
      onLoadEarlier: () => {},
      onJumpToStart: () => {},
    }),
  );
  assert.match(windowed, /data-testid="native-earlier-history-banner"/);
  assert.match(windowed, /Showing recent history \(from event #401 of 820\)/);
  assert.match(windowed, /data-testid="native-load-earlier"/);
  assert.match(windowed, /Load earlier/);
  assert.match(windowed, /data-testid="native-jump-to-start"/);
  assert.match(windowed, /Jump to start/);
});
