import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildContextFillMetrics } from '../../src/client-cache/native-context-meter.js';
import {
  createLiveSessionUsage,
  createUnavailableLiveSessionUsage,
  deriveNativeSessionAnalytics,
  formatInlineLiveSessionCost,
  formatSessionAnalyticsPillLabel,
  type NativeSessionEvent,
} from '../../src/index.js';

function usageEvent(
  sequence: number,
  usage: NonNullable<NativeSessionEvent['usage']>,
  model?: string,
): NativeSessionEvent {
  return {
    sequence,
    at: '2026-12-10T00:00:00.000Z',
    sessionId: 'sess-1',
    generation: 'gen-1',
    commandId: `cmd-${sequence}`,
    type: 'turn.usage',
    usage,
    ...(model ? { data: { model } } : {}),
  };
}

test('formatInlineLiveSessionCost distinguishes exact reported vs estimated cost and omits local-free/unavailable', () => {
  const reportedAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'claude', model: 'claude-sonnet-5' },
    events: [usageEvent(1, { inputTokens: 10_000, outputTokens: 2_000, costUsd: 0.42 })],
  });
  const reported = formatInlineLiveSessionCost({ analytics: reportedAnalytics });
  assert.deepEqual(reported, {
    label: '$0.42',
    costUsd: 0.42,
    costSource: 'reported',
    estimated: false,
    description: 'Session cost $0.42 (reported)',
  });

  // Sub-cent precision uses 4 decimals cleanly.
  const subCent = formatInlineLiveSessionCost({
    analytics: { costUsd: 0.0042, costSource: 'reported' },
  });
  assert.equal(subCent?.label, '$0.0042');

  // Token-estimated fallback when runner reports tokens + model without inline costUsd (e.g. Codex).
  const estimatedAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'codex', model: 'gpt-5.3-codex' },
    events: [usageEvent(1, { inputTokens: 1_000_000, outputTokens: 100_000 })],
  });
  const estimated = formatInlineLiveSessionCost({ analytics: estimatedAnalytics });
  assert.ok(estimated);
  assert.equal(estimated.label, '~$3.15');
  assert.equal(estimated.costSource, 'estimated');
  assert.equal(estimated.estimated, true);
  assert.equal(estimated.description, 'Estimated session cost ~$3.15');

  // Local-free omits inline paid cost rather than rendering $0.00.
  const localAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'pi', model: 'local/local-coder-32b' },
    events: [usageEvent(1, { inputTokens: 8_000, outputTokens: 2_000, local: true })],
  });
  assert.equal(formatInlineLiveSessionCost({ analytics: localAnalytics }), null);

  // Unknown unpriced remote model omits inline cost rather than fabricating $0.00.
  const unpricedAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'pi', model: 'custom-unlisted-model' },
    events: [usageEvent(1, { inputTokens: 8_000, outputTokens: 2_000, local: false })],
  });
  assert.equal(formatInlineLiveSessionCost({ analytics: unpricedAnalytics }), null);
});

test('formatInlineLiveSessionCost falls back to LiveSessionUsage and estimates from tokens+model when costUsd is null', () => {
  const reportedLive = createLiveSessionUsage({
    runner: 'pi',
    runnerSessionId: 'pi-1',
    costUsd: 0.19,
    costSource: 'reported',
    totalTokens: 12_000,
    observedAt: '2026-12-10T00:01:00.000Z',
  });
  const fromLive = formatInlineLiveSessionCost({ liveUsage: reportedLive });
  assert.equal(fromLive?.label, '$0.19');
  assert.equal(fromLive?.costSource, 'reported');

  // LiveSessionUsage with tokens + known model but null costUsd estimates from shared rate table.
  const tokenOnlyLive = createLiveSessionUsage({
    runner: 'codex',
    runnerSessionId: 'codex-1',
    model: 'gpt-5.3-codex',
    inputTokens: 1_000_000,
    outputTokens: 100_000,
    totalTokens: 1_100_000,
    costUsd: null,
    costSource: 'unavailable',
    observedAt: '2026-12-10T00:01:00.000Z',
  });
  const estimatedFromLive = formatInlineLiveSessionCost({ liveUsage: tokenOnlyLive });
  assert.equal(estimatedFromLive?.label, '~$3.15');
  assert.equal(estimatedFromLive?.costSource, 'estimated');

  // Local-free and available:false liveUsage omit inline cost.
  const localLive = createLiveSessionUsage({
    runner: 'pi',
    runnerSessionId: 'pi-local',
    model: 'ollama/qwen-local',
    inputTokens: 5_000,
    outputTokens: 1_000,
    costUsd: 0,
    costSource: 'local-free',
    observedAt: '2026-12-10T00:01:00.000Z',
  });
  assert.equal(formatInlineLiveSessionCost({ liveUsage: localLive }), null);

  const unavailableLive = createUnavailableLiveSessionUsage({
    runner: 'cursor',
    runnerSessionId: 'cursor-1',
    observedAt: '2026-12-10T00:01:00.000Z',
  });
  assert.equal(formatInlineLiveSessionCost({ liveUsage: unavailableLive }), null);

  // When analytics has no data yet (costSource === 'unavailable'), liveUsage still surfaces.
  const emptyAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'pi', model: 'claude-sonnet-5' },
    events: [],
  });
  assert.equal(
    formatInlineLiveSessionCost({ analytics: emptyAnalytics, liveUsage: reportedLive })?.label,
    '$0.19',
  );
});

test('formatSessionAnalyticsPillLabel supports includeCost: false without duplicating inline cost pill', () => {
  const analytics = deriveNativeSessionAnalytics({
    session: { runner: 'claude', model: 'claude-sonnet-5' },
    events: [usageEvent(1, { inputTokens: 100_000, outputTokens: 20_000, costUsd: 0.48 })],
  });
  const contextFill = buildContextFillMetrics({
    usedTokens: 84_000,
    contextWindowTokens: 200_000,
    source: 'reported',
  });
  assert.equal(formatSessionAnalyticsPillLabel(contextFill, analytics), '42% · $0.48');
  assert.equal(
    formatSessionAnalyticsPillLabel(contextFill, analytics, { includeCost: false }),
    '42% · 120k tok',
  );
  assert.equal(formatSessionAnalyticsPillLabel(null, analytics, { includeCost: false }), '120k');
});
