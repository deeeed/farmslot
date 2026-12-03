import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildContextFillMetrics,
  computeContextFillTone,
  formatContextBreakdownLine,
  formatContextTokens,
  resolveModelContextWindow,
  resolveNativeSessionContextFill,
} from '../../src/client-cache/native-context-meter.js';
import type { NativeSessionEvent, NativeSessionInfo } from '../../src/rpc/native-session.js';

function makeSession(
  overrides: Partial<
    Pick<NativeSessionInfo, 'runner' | 'model' | 'observedModel' | 'contextCompactions'>
  > = {},
): Pick<NativeSessionInfo, 'runner' | 'model' | 'observedModel' | 'contextCompactions'> {
  return {
    runner: 'claude',
    model: 'sonnet',
    ...overrides,
  };
}

function makeEvent(
  sequence: number,
  type: NativeSessionEvent['type'],
  usage?: NativeSessionEvent['usage'],
  at = `2026-12-03T00:00:0${sequence}.000Z`,
): NativeSessionEvent {
  return {
    sessionId: 'sess-1',
    sequence,
    generation: 'gen-1',
    at,
    type,
    ...(usage ? { usage } : {}),
  };
}

test('formatContextTokens formats small, thousands, and millions cleanly', () => {
  assert.equal(formatContextTokens(0), '0');
  assert.equal(formatContextTokens(840), '840');
  assert.equal(formatContextTokens(1_250), '1.3k');
  assert.equal(formatContextTokens(9_000), '9k');
  assert.equal(formatContextTokens(84_000), '84k');
  assert.equal(formatContextTokens(200_000), '200k');
  assert.equal(formatContextTokens(1_000_000), '1M');
  assert.equal(formatContextTokens(1_250_000), '1.3M');
});

test('computeContextFillTone maps ok (<70), warn (70..84), and critical (>=85)', () => {
  assert.equal(computeContextFillTone(0), 'ok');
  assert.equal(computeContextFillTone(69), 'ok');
  assert.equal(computeContextFillTone(70), 'warn');
  assert.equal(computeContextFillTone(84), 'warn');
  assert.equal(computeContextFillTone(85), 'critical');
  assert.equal(computeContextFillTone(100), 'critical');
});

test('buildContextFillMetrics clamps fillPercent to 0..100 and formats detail labels', () => {
  const normal = buildContextFillMetrics({
    usedTokens: 84_000,
    contextWindowTokens: 200_000,
    source: 'reported',
  });
  assert.deepEqual(normal, {
    usedTokens: 84_000,
    contextWindowTokens: 200_000,
    fillPercent: 42,
    tone: 'ok',
    source: 'reported',
    compactLabel: '42%',
    detailLabel: '84k / 200k · 42%',
  });

  const overflow = buildContextFillMetrics({
    usedTokens: 260_000,
    contextWindowTokens: 200_000,
    source: 'estimated',
  });
  assert.equal(overflow?.fillPercent, 100);
  assert.equal(overflow?.tone, 'critical');

  assert.equal(
    buildContextFillMetrics({ usedTokens: -1, contextWindowTokens: 200_000, source: 'reported' }),
    null,
  );
  assert.equal(
    buildContextFillMetrics({ usedTokens: 1000, contextWindowTokens: 0, source: 'reported' }),
    null,
  );
});

test('resolveModelContextWindow maps known models and returns undefined for unknown models', () => {
  assert.equal(resolveModelContextWindow('sonnet'), 200_000);
  assert.equal(resolveModelContextWindow('litellm/claude-opus-5-5'), 200_000);
  assert.equal(resolveModelContextWindow('claude-sonnet-4-5[1m]'), 1_000_000);
  assert.equal(resolveModelContextWindow('gpt-6.2-astra'), 272_000);
  assert.equal(resolveModelContextWindow('gpt-5.6-sol'), 272_000);
  assert.equal(resolveModelContextWindow('localsparks/deepseek-v4.1-flash-s1234'), 1_000_000);
  assert.equal(resolveModelContextWindow('localsparks/glm-5.3-flash-s12'), 1_000_000);
  assert.equal(resolveModelContextWindow('grok-4.7-high'), 256_000);
  assert.equal(resolveModelContextWindow('gemini-2.5-pro'), 1_000_000);
  assert.equal(resolveModelContextWindow('unknown-custom-model'), undefined);
  assert.equal(resolveModelContextWindow(undefined), undefined);
});

test('resolveNativeSessionContextFill ignores cumulative per-turn totals lacking occupancy readings', () => {
  assert.equal(resolveNativeSessionContextFill(undefined, []), null);
  assert.equal(
    resolveNativeSessionContextFill(makeSession(), [makeEvent(1, 'turn.started')]),
    null,
  );
  // Cumulative per-turn totals (without usage.context) must NOT be misrepresented as window occupancy.
  assert.equal(
    resolveNativeSessionContextFill(
      makeSession({ runner: 'pi', observedModel: 'litellm/claude-opus-5-5' }),
      [
        makeEvent(2, 'turn.usage', {
          inputTokens: 24_000,
          cacheReadTokens: 150_000,
          outputTokens: 6_000,
        }),
      ],
    ),
    null,
  );
  assert.equal(
    resolveNativeSessionContextFill(makeSession(), [
      makeEvent(3, 'turn.completed', {
        tokens: { inputTokens: 180_000, outputTokens: 5_000, totalTokens: 185_000 },
      }),
    ]),
    null,
  );
});

test('resolveNativeSessionContextFill prefers latest runner-reported usage.context reading', () => {
  const events: NativeSessionEvent[] = [
    makeEvent(1, 'turn.completed', {
      context: { used: 40_000, size: 200_000 },
      tokens: { inputTokens: 38_000, outputTokens: 2_000, totalTokens: 40_000 },
    }),
    makeEvent(2, 'turn.usage', {
      context: { used: 150_000, size: 200_000 },
      inputTokens: 140_000,
      outputTokens: 2_500,
      costUsd: 0.42,
    }),
  ];
  const metrics = resolveNativeSessionContextFill(makeSession({ model: 'unknown-acp' }), events);
  assert.ok(metrics);
  assert.equal(metrics.source, 'reported');
  assert.equal(metrics.usedTokens, 150_000);
  assert.equal(metrics.contextWindowTokens, 200_000);
  assert.equal(metrics.fillPercent, 75);
  assert.equal(metrics.tone, 'warn');
  assert.equal(metrics.detailLabel, '150k / 200k · 75%');
  assert.equal(formatContextBreakdownLine(metrics.breakdown), 'In 140k · Out 2.5k · $0.42');
});

test('resolveNativeSessionContextFill retains last occupancy when older transcript rows age out', () => {
  const session = makeSession({ model: 'sonnet' });
  const initial = resolveNativeSessionContextFill(session, [
    makeEvent(1, 'turn.completed', { context: { used: 120_000, size: 200_000 } }),
  ]);
  assert.ok(initial);
  assert.equal(initial.fillPercent, 60);

  // Subsequent 400-row projection window without the old usage event preserves the retained reading.
  const retained = resolveNativeSessionContextFill(
    session,
    [makeEvent(500, 'text.delta')],
    initial,
  );
  assert.deepEqual(retained, initial);
});

test('resolveNativeSessionContextFill reflects a newer confirmed compaction postTokens reading', () => {
  const events: NativeSessionEvent[] = [
    makeEvent(
      1,
      'turn.completed',
      { context: { used: 180_000, size: 200_000 } },
      '2026-12-03T00:01:00.000Z',
    ),
  ];
  const session = makeSession({
    contextCompactions: [
      {
        operationId: 'op-1',
        lineageId: 'lin-1',
        packetDigest: 'dig-1',
        nativeSessionId: 'native-1',
        focusSha256: 'abc',
        status: 'confirmed',
        requestedAt: '2026-12-03T00:01:30.000Z',
        evidence: {
          nativeSessionId: 'native-1',
          boundaryId: 'b-1',
          completedAt: '2026-12-03T00:02:00.000Z',
          preTokens: 180_000,
          postTokens: 36_000,
        },
      },
    ],
  });
  const metrics = resolveNativeSessionContextFill(session, events);
  assert.ok(metrics);
  assert.equal(metrics.usedTokens, 36_000);
  assert.equal(metrics.contextWindowTokens, 200_000);
  assert.equal(metrics.fillPercent, 18);
  assert.equal(metrics.tone, 'ok');

  // Even without transcript usage events, confirmed compaction + known model window derives occupancy.
  const compactionOnly = resolveNativeSessionContextFill(session, []);
  assert.ok(compactionOnly);
  assert.equal(compactionOnly.usedTokens, 36_000);
  assert.equal(compactionOnly.contextWindowTokens, 200_000);
  assert.equal(compactionOnly.source, 'estimated');

  // A subsequent confirmed compaction preserves the retained 'estimated' capacity source.
  const secondCompactionSession = makeSession({
    contextCompactions: [
      ...session.contextCompactions!,
      {
        operationId: 'op-2',
        lineageId: 'lin-1',
        packetDigest: 'dig-2',
        nativeSessionId: 'native-1',
        focusSha256: 'def',
        status: 'confirmed',
        requestedAt: '2026-12-03T00:05:00.000Z',
        evidence: {
          nativeSessionId: 'native-1',
          boundaryId: 'b-2',
          completedAt: '2026-12-03T00:06:00.000Z',
          preTokens: 160_000,
          postTokens: 28_000,
        },
      },
    ],
  });
  const second = resolveNativeSessionContextFill(secondCompactionSession, [], compactionOnly);
  assert.ok(second);
  assert.equal(second.usedTokens, 28_000);
  assert.equal(second.source, 'estimated');
});
