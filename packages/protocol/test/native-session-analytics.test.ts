import assert from 'node:assert/strict';
import test from 'node:test';

import { buildContextFillMetrics } from '../src/client-cache/native-context-meter.js';
import {
  accumulateNativeSessionAnalytics,
  deriveNativeSessionAnalytics,
  estimateNativeSessionCostUsd,
  formatCompactionDividerText,
  formatNativeSessionAnalyticsDisplay,
  formatSessionAnalyticsPillLabel,
  formatSubagentActivitySummary,
  formatSubagentMetricDetail,
  formatSubagentModelLabel,
  isSubagentActiveInSession,
  isSubagentToolCall,
  NATIVE_ANALYTICS_MAX_SUBAGENTS,
  type NativeSessionEvent,
  type NativeSessionInfo,
  resolveNativeSessionModelRates,
} from '../src/index.js';

function ev(
  sequence: number,
  type: NativeSessionEvent['type'],
  extra: Partial<NativeSessionEvent> = {},
): NativeSessionEvent {
  return {
    sessionId: 'sess-1',
    sequence,
    generation: 'gen-1',
    at: `2026-12-07T00:00:${String(sequence % 60).padStart(2, '0')}.000Z`,
    type,
    ...extra,
  };
}

const baseSession: Pick<
  NativeSessionInfo,
  'runner' | 'model' | 'observedModel' | 'contextCompactions'
> = {
  runner: 'pi',
  model: 'claude-sonnet-4-6',
};

test('sums multi-step Pi turn.usage without double-counting reasoning or repeated turn.completed', () => {
  const events: NativeSessionEvent[] = [
    ev(1, 'command.submitted', { commandId: 'c1', text: 'Inspect files' }),
    ev(2, 'turn.usage', {
      commandId: 'c1',
      usage: {
        inputTokens: 10_000,
        outputTokens: 2_000,
        cacheReadTokens: 80_000,
        cacheWriteTokens: 4_000,
        reasoningTokens: 800,
        costUsd: 0.12,
        tokensPerSecond: 62.5,
      },
    }),
    // Second LLM step within the same commandId (tool loop in Pi) MUST be summed.
    ev(3, 'turn.usage', {
      commandId: 'c1',
      usage: {
        inputTokens: 6_000,
        outputTokens: 1_500,
        cacheReadTokens: 76_000,
        costUsd: 0.08,
        tokensPerSecond: 74,
      },
    }),
    // A duplicate usage summary on turn.completed for the same commandId MUST NOT double-count.
    ev(4, 'turn.completed', {
      commandId: 'c1',
      status: 'completed',
      usage: {
        inputTokens: 16_000,
        outputTokens: 3_500,
        cacheReadTokens: 156_000,
        costUsd: 0.2,
      },
    }),
  ];

  const analytics = deriveNativeSessionAnalytics({ session: baseSession, events });
  assert.equal(analytics.hasData, true);
  assert.equal(analytics.turnsWithUsage, 2);
  assert.equal(analytics.inputTokens, 16_000);
  assert.equal(analytics.outputTokens, 3_500);
  assert.equal(analytics.cacheReadTokens, 156_000);
  assert.equal(analytics.cacheWriteTokens, 4_000);
  assert.equal(analytics.reasoningTokens, 800);
  // Reasoning (800) is inside output (3500), so total = 16000 + 3500 + 156000 + 4000 = 179500.
  assert.equal(analytics.totalTokens, 179_500);
  assert.equal(analytics.costSource, 'reported');
  assert.ok(Math.abs((analytics.costUsd ?? 0) - 0.2) < 1e-9);
  assert.equal(analytics.compactCostLabel, '$0.20');
  // 156000 / (16000 + 156000 + 4000) = 88.6% -> 89%
  assert.equal(analytics.cacheHitRatePercent, 89);
  assert.equal(analytics.cacheEfficiencyTone, 'good');
  assert.equal(analytics.compactCacheLabel, '89% cache');
  assert.equal(analytics.lastTokensPerSecond, 74);
  assert.equal(analytics.compactSummaryLine, '$0.20 · 180k tok · 89% cache');
});

test('handles ACP cumulative usage.cost without double-counting and respects tokens.totalTokens', () => {
  const events: NativeSessionEvent[] = [
    ev(1, 'turn.completed', {
      commandId: 'c1',
      status: 'completed',
      usage: {
        tokens: {
          inputTokens: 13_705,
          outputTokens: 25,
          totalTokens: 13_730,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          thoughtTokens: 23,
        },
        cost: { amount: 0.02, currency: 'USD' },
      },
    }),
    ev(2, 'turn.completed', {
      commandId: 'c2',
      status: 'completed',
      usage: {
        tokens: {
          inputTokens: 5_000,
          outputTokens: 100,
          totalTokens: 15_100,
          cachedReadTokens: 10_000,
          thoughtTokens: 40,
        },
        cost: { amount: 0.05, currency: 'USD' },
      },
    }),
  ];

  const analytics = deriveNativeSessionAnalytics({
    session: { runner: 'antigravity', model: 'gemini-4-neon' },
    events,
  });
  assert.equal(analytics.turnsWithUsage, 2);
  assert.equal(analytics.totalTokens, 28_830);
  assert.equal(analytics.costSource, 'reported');
  // Cumulative ACP cost is replaced ($0.05), never summed ($0.07).
  assert.equal(analytics.costUsd, 0.05);
  assert.equal(analytics.compactCostLabel, '$0.05');
  // 10000 / (18705 + 10000) = 34.8% -> 35% (fair)
  assert.equal(analytics.cacheHitRatePercent, 35);
  assert.equal(analytics.cacheEfficiencyTone, 'fair');
});

test('marks local models as $0.00 local, estimates known models, and leaves unknown models unavailable', () => {
  const localEvents = [
    ev(1, 'turn.usage', {
      commandId: 'c1',
      usage: { inputTokens: 12_000, outputTokens: 800, local: true },
    }),
  ];
  const localAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'pi', model: 'local/local-coder-32b' },
    events: localEvents,
  });
  assert.equal(localAnalytics.costSource, 'local-free');
  assert.equal(localAnalytics.costUsd, 0);
  assert.equal(localAnalytics.compactCostLabel, '$0.00 local');

  const estimatedEvents = [
    ev(1, 'turn.completed', {
      commandId: 'c1',
      status: 'completed',
      usage: {
        tokens: {
          inputTokens: 100_000,
          outputTokens: 10_000,
          totalTokens: 110_000,
        },
      },
    }),
  ];
  const estimated = deriveNativeSessionAnalytics({
    session: { runner: 'claude', model: 'claude-sonnet-4-6' },
    events: estimatedEvents,
  });
  assert.equal(estimated.costSource, 'estimated');
  // 0.1M * $3 + 0.01M * $15 = $0.45
  assert.ok(Math.abs((estimated.costUsd ?? 0) - 0.45) < 1e-9);
  assert.equal(estimated.compactCostLabel, '~$0.45');
  assert.equal(formatNativeSessionAnalyticsDisplay(estimated).costText, '~$0.45 est.');

  const unknownModel = deriveNativeSessionAnalytics({
    session: { runner: 'acp', model: 'acme/mystery-model-99' },
    events: estimatedEvents,
  });
  assert.equal(unknownModel.costSource, 'unavailable');
  assert.equal(unknownModel.costUsd, undefined);
  assert.equal(unknownModel.compactCostLabel, undefined);

  // Delegates Gemini pricing to canonical dated `geminiReferenceRates`:
  // - gemini-4-carbon on 2026-12-07 uses the post-2026-12-01 rate ($4 input / $20 output).
  // - gemini-2.5-flash-lite matches its own rate ($0.10 / $0.40), not gemini-2.5-flash.
  // - gemini-2.5-pro remains unpriced (tier depends on per-request prompt size).
  const geminiCarbon = deriveNativeSessionAnalytics({
    session: { runner: 'antigravity', model: 'gemini-4-carbon-high' },
    events: estimatedEvents,
  });
  assert.equal(geminiCarbon.costSource, 'estimated');
  assert.ok(Math.abs((geminiCarbon.costUsd ?? 0) - 0.6) < 1e-9);

  const geminiFlashLite = deriveNativeSessionAnalytics({
    session: { runner: 'antigravity', model: 'gemini-2.5-flash-lite' },
    events: estimatedEvents,
  });
  assert.equal(geminiFlashLite.costSource, 'estimated');
  assert.ok(Math.abs((geminiFlashLite.costUsd ?? 0) - 0.014) < 1e-9);

  const geminiPro = deriveNativeSessionAnalytics({
    session: { runner: 'antigravity', model: 'gemini-2.5-pro' },
    events: estimatedEvents,
  });
  assert.equal(geminiPro.costSource, 'unavailable');
});

test('summarizes confirmed compactions, reclaimed tokens, and subagents honestly', () => {
  const events: NativeSessionEvent[] = [
    ev(1, 'tool.started', {
      nativeId: 'sa-1',
      at: '2026-12-07T00:00:10.000Z',
      tool: { name: 'Agent', title: 'Explore protocol exports' },
    }),
    ev(2, 'tool.completed', {
      nativeId: 'sa-1',
      at: '2026-12-07T00:00:13.200Z',
      tool: { name: 'Agent', status: 'completed', output: 'Done' },
    }),
    ev(3, 'tool.started', {
      nativeId: 'sa-2',
      at: '2026-12-07T00:00:20.000Z',
      tool: { name: 'Task', input: { description: 'Verify tests' } },
    }),
    ev(4, 'tool.completed', {
      nativeId: 'sa-2',
      at: '2026-12-07T00:00:24.000Z',
      tool: {
        name: 'Task',
        status: 'completed',
        output: { usage: { totalTokens: 12_000, costUsd: 0.04 } },
      },
    }),
  ];

  const withChildUsage = deriveNativeSessionAnalytics({
    session: {
      runner: 'claude',
      model: 'claude-sonnet-4-6',
      contextCompactions: [
        {
          operationId: 'op-1',
          lineageId: 'lin-1',
          packetDigest: 'd1',
          nativeSessionId: 'ns-1',
          focusSha256: 'f1',
          status: 'confirmed',
          requestedAt: '2026-12-07T00:00:30.000Z',
          evidence: {
            nativeSessionId: 'ns-1',
            boundaryId: 'b1',
            completedAt: '2026-12-07T00:00:31.000Z',
            preTokens: 160_000,
            postTokens: 48_000,
          },
        },
        {
          operationId: 'op-2',
          lineageId: 'lin-1',
          packetDigest: 'd2',
          nativeSessionId: 'ns-1',
          focusSha256: 'f2',
          status: 'confirmed',
          requestedAt: '2026-12-07T00:05:00.000Z',
          evidence: {
            nativeSessionId: 'ns-1',
            boundaryId: 'b2',
            completedAt: '2026-12-07T00:05:02.000Z',
            preTokens: 90_000,
            postTokens: 60_000,
          },
        },
      ],
    },
    events,
  });

  assert.equal(withChildUsage.compactionCount, 2);
  assert.equal(withChildUsage.totalTokensReclaimed, 142_000);
  assert.equal(withChildUsage.compactCompactionLabel, '2 compactions');
  assert.equal(withChildUsage.subagentCount, 2);
  assert.equal(withChildUsage.hasSubagentUsage, true);
  assert.equal(withChildUsage.subagentTokensTotal, 12_000);
  assert.equal(withChildUsage.subagentCostUsdTotal, 0.04);
  assert.equal(formatSubagentMetricDetail(withChildUsage.subagents[0]!), 'completed · 3.2s');
  assert.equal(
    formatSubagentMetricDetail(withChildUsage.subagents[1]!),
    'completed · 4s · 12k tok · $0.04',
  );

  // Without child usage, reports honestly that runner did not expose child usage.
  const withoutChildUsage = deriveNativeSessionAnalytics({
    session: baseSession,
    events: events.slice(0, 2),
  });
  assert.equal(withoutChildUsage.subagentCount, 1);
  assert.equal(withoutChildUsage.hasSubagentUsage, false);
  assert.equal(
    formatNativeSessionAnalyticsDisplay(withoutChildUsage).subagentUsageNote,
    'usage not reported by runner',
  );
});

test('bounds stored subagents to 24 and folds deltas onto cumulative accumulator without double-counting', () => {
  const manySubagents: NativeSessionEvent[] = [];
  for (let i = 1; i <= 30; i += 1) {
    manySubagents.push(
      ev(i, 'tool.started', {
        nativeId: `sub-${i}`,
        tool: { name: 'Subagent', title: `Worker ${i}` },
      }),
    );
  }
  const seed = accumulateNativeSessionAnalytics([
    ...manySubagents,
    ev(31, 'turn.usage', {
      commandId: 'c1',
      usage: { inputTokens: 20_000, outputTokens: 2_000, costUsd: 0.1 },
    }),
  ]);
  assert.equal(seed.subagentCount, 30);
  assert.equal(seed.subagents?.length, NATIVE_ANALYTICS_MAX_SUBAGENTS);
  assert.equal(seed.subagents?.[0]?.id, 'gen-1:sub-7');

  // A stale cumulative accumulator from another session is ignored when session.id differs.
  const otherSession = deriveNativeSessionAnalytics({
    session: { ...baseSession, id: 'sess-other', generation: 'gen-1' },
    cumulative: seed,
    events: [
      ev(1, 'turn.usage', {
        sessionId: 'sess-other',
        commandId: 'c1',
        usage: { inputTokens: 1_000, outputTokens: 500, costUsd: 0.01 },
      }),
    ],
  });
  assert.equal(otherSession.totalTokens, 1_500);
  assert.equal(otherSession.subagentCount, 0);

  // Resuming the SAME session under a new generation preserves prior cumulative totals.
  const resumedSession = deriveNativeSessionAnalytics({
    session: { ...baseSession, id: 'sess-1', generation: 'gen-2' },
    cumulative: seed,
    events: [],
  });
  assert.equal(resumedSession.totalTokens, 22_000);
  assert.equal(resumedSession.subagentCount, 30);
  assert.ok(Math.abs((resumedSession.costUsd ?? 0) - 0.1) < 1e-9);

  // Replaying seq 31 alongside new seq 32 only counts seq 32.
  const derived = deriveNativeSessionAnalytics({
    session: baseSession,
    cumulative: seed,
    events: [
      ev(31, 'turn.usage', {
        commandId: 'c1',
        usage: { inputTokens: 20_000, outputTokens: 2_000, costUsd: 0.1 },
      }),
      ev(32, 'turn.usage', {
        commandId: 'c2',
        usage: { inputTokens: 10_000, outputTokens: 1_000, costUsd: 0.05 },
      }),
    ],
  });
  assert.equal(derived.totalTokens, 33_000);
  assert.ok(Math.abs((derived.costUsd ?? 0) - 0.15) < 1e-9);

  const contextFill = buildContextFillMetrics({
    usedTokens: 84_000,
    contextWindowTokens: 200_000,
    source: 'reported',
  });
  assert.equal(formatSessionAnalyticsPillLabel(contextFill, derived), '42% · $0.15');
  assert.equal(formatSessionAnalyticsPillLabel(null, derived), '33k · $0.15');
});

test('extracts role, prompt preview, and model for invoke_subagent and Agent calls', () => {
  const events: NativeSessionEvent[] = [
    ev(1, 'tool.started', {
      nativeId: 'sa-pascal',
      at: '2026-12-07T00:00:10.000Z',
      tool: {
        name: 'invoke_subagent',
        input: {
          TypeName: 'research',
          Role: 'Codebase Researcher',
          Model: 'flash',
          Prompt: 'Inspect workspace media rendering and range streaming endpoints.',
        },
      },
    }),
    ev(2, 'tool.started', {
      nativeId: 'sa-inherit',
      at: '2026-12-07T00:00:12.000Z',
      tool: {
        name: 'invoke_subagent',
        input: {
          TypeName: 'image-generator',
          Role: 'Image Generator',
          Model: 'inherit',
          Prompt: 'Generate a crisp monochrome icon.',
        },
      },
    }),
    ev(3, 'tool.completed', {
      nativeId: 'sa-pascal',
      at: '2026-12-07T00:00:28.000Z',
      tool: { name: 'invoke_subagent', status: 'completed' },
    }),
  ];

  const analytics = deriveNativeSessionAnalytics({ session: baseSession, events });
  assert.equal(analytics.subagentCount, 2);
  assert.equal(analytics.subagents.length, 2);

  const first = analytics.subagents[0]!;
  assert.equal(first.label, 'Codebase Researcher');
  assert.equal(first.status, 'completed');
  assert.equal(first.model, 'flash');
  assert.equal(
    first.description,
    'Inspect workspace media rendering and range streaming endpoints.',
  );
  assert.equal(first.elapsedMs, 18_000);

  const second = analytics.subagents[1]!;
  assert.equal(second.label, 'Image Generator');
  assert.equal(second.status, 'running');
  assert.equal(second.model, 'claude-sonnet-4-6');
  assert.equal(second.modelInherited, true);
  assert.equal(second.description, 'Generate a crisp monochrome icon.');

  // Interrupting a turn settles orphaned running subagents as failed so UI pills never stick forever,
  // while leaving subagents from another generation untouched.
  const interrupted = deriveNativeSessionAnalytics({
    session: baseSession,
    events: [
      ...events,
      ev(4, 'tool.started', {
        nativeId: 'sa-other-gen',
        at: '2026-12-07T00:00:15.000Z',
        generation: 'gen-2',
        tool: {
          name: 'invoke_subagent',
          input: { Role: 'Other Gen Worker' },
        },
      }),
      ev(5, 'turn.completed', {
        at: '2026-12-07T00:00:32.000Z',
        generation: 'gen-1',
        status: 'interrupted',
      }),
    ],
  });
  assert.equal(interrupted.subagents[1]?.status, 'failed');
  assert.equal(interrupted.subagents[1]?.elapsedMs, 20_000);
  assert.equal(interrupted.subagents[2]?.status, 'running');
});

test('tracks lifetime turns, user/assistant messages, and deduplicated context.compacted across eviction', () => {
  const earlyEvents: NativeSessionEvent[] = [
    ev(1, 'command.submitted', { commandId: 'c1', text: 'First question' }),
    ev(2, 'text.delta', { commandId: 'c1', text: 'Part 1 ' }),
    ev(3, 'text.delta', { commandId: 'c1', text: 'Part 2' }),
    ev(4, 'turn.completed', { commandId: 'c1', status: 'completed' }),
    ev(5, 'context.compacted', {
      at: '2026-12-07T00:01:00.000Z',
      nativeId: 'b-shared',
      compaction: {
        trigger: 'manual',
        boundaryId: 'b-shared',
        preTokens: 148_000,
        postTokens: 32_000,
      },
    }),
    ev(6, 'command.submitted', { commandId: 'c2', text: 'Tool-only turn' }),
    ev(7, 'turn.completed', { commandId: 'c2', status: 'completed' }),
    ev(8, 'context.compacted', {
      at: '2026-12-07T00:02:00.000Z',
      nativeId: 'b-auto',
      compaction: {
        trigger: 'auto',
        boundaryId: 'b-auto',
        preTokens: 120_000,
        postTokens: 40_000,
      },
    }),
  ];

  // Accumulate from sequence 1 (simulating server journal accumulator before 400-row eviction).
  const seed = accumulateNativeSessionAnalytics(earlyEvents);
  assert.equal(seed.totalTurns, 2);
  assert.equal(seed.totalUserMessages, 2);
  assert.equal(seed.totalAssistantMessages, 2);
  assert.equal(seed.compactionCount, 2);
  assert.equal(seed.compactionTokensReclaimed, 196_000);

  // Derive after eviction (only seq 405..407 remain in active tail), with session.contextCompactions
  // containing BOTH the shared boundary `b-shared` (must NOT double-count!) and a legacy record `b-legacy`.
  const derived = deriveNativeSessionAnalytics({
    session: {
      ...baseSession,
      id: 'sess-1',
      contextCompactions: [
        {
          operationId: 'op-shared',
          lineageId: 'lin-1',
          packetDigest: 'd1',
          nativeSessionId: 'ns-1',
          focusSha256: 'f1',
          status: 'confirmed',
          requestedAt: '2026-12-07T00:00:58.000Z',
          evidence: {
            nativeSessionId: 'ns-1',
            boundaryId: 'b-shared',
            completedAt: '2026-12-07T00:01:00.000Z',
            preTokens: 148_000,
            postTokens: 32_000,
          },
        },
        {
          operationId: 'op-legacy',
          lineageId: 'lin-1',
          packetDigest: 'd2',
          nativeSessionId: 'ns-1',
          focusSha256: 'f2',
          status: 'confirmed',
          requestedAt: '2026-12-07T00:03:00.000Z',
          evidence: {
            nativeSessionId: 'ns-1',
            boundaryId: 'b-legacy',
            completedAt: '2026-12-07T00:03:02.000Z',
            preTokens: 90_000,
            postTokens: 30_000,
          },
        },
      ],
    },
    cumulative: seed,
    events: [
      ev(405, 'command.submitted', { commandId: 'c99', text: 'Late turn' }),
      ev(406, 'text.delta', { commandId: 'c99', text: 'Late reply' }),
      ev(407, 'turn.completed', { commandId: 'c99', status: 'completed' }),
    ],
  });

  assert.equal(derived.hasData, true);
  assert.equal(derived.totalTurns, 3);
  assert.equal(derived.totalUserMessages, 3);
  assert.equal(derived.totalAssistantMessages, 3);
  // 2 event compactions (`b-shared`, `b-auto`) + 1 distinct legacy record (`b-legacy`) = 3 (never 4!).
  assert.equal(derived.compactionCount, 3);
  assert.equal(derived.compactionTokensReclaimed, 256_000);
  assert.equal(derived.totalTokensReclaimed, 256_000);
  assert.equal(derived.latestCompaction?.boundaryId, 'b-legacy');

  const display = formatNativeSessionAnalyticsDisplay(derived);
  assert.equal(display.totalTurns, 3);
  assert.equal(display.totalUserMessages, 3);
  assert.equal(display.totalAssistantMessages, 3);
  assert.equal(display.compactionCount, 3);
  assert.equal(display.compactionTokensReclaimed, 256_000);
  assert.equal(display.latestCompaction?.boundaryId, 'b-legacy');

  // Divider text formatting covers full token metadata, partial metadata, and clean fallback.
  assert.equal(
    formatCompactionDividerText({ trigger: 'auto', preTokens: 148_000, postTokens: 32_000 }),
    'Context compacted (auto) · 148k → 32k tokens',
  );
  assert.equal(
    formatCompactionDividerText({ trigger: 'manual', preTokens: 9_000 }),
    'Context compacted (manual) · from 9k tokens',
  );
  assert.equal(formatCompactionDividerText(undefined), 'Context compacted');
});

test('resolves verified Cursor, Claude 5, Codex 5.3, Composer 2.5, and Grok 4.x reference rates while leaving unverified fast/auto models unpriced', () => {
  // Specific 5.5 keys must match before 5 so opus-5-5 gets $4/$20 while opus-5 gets $5/$25.
  assert.deepEqual(resolveNativeSessionModelRates('claude-opus-5-5-high'), {
    input: 4,
    output: 20,
    cacheRead: 0.2,
    cacheWrite: 5,
  });
  assert.deepEqual(resolveNativeSessionModelRates('claude-opus-5-thinking-high'), {
    input: 5,
    output: 25,
    cacheRead: 0.5,
    cacheWrite: 6.25,
  });
  assert.deepEqual(resolveNativeSessionModelRates('claude-sonnet-5-5-high'), {
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 2.5,
  });
  assert.deepEqual(resolveNativeSessionModelRates('claude-sonnet-5-thinking-high'), {
    input: 2,
    output: 10,
    cacheRead: 0.2,
    cacheWrite: 2.5,
  });
  assert.deepEqual(resolveNativeSessionModelRates('composer-2.5'), {
    input: 0.5,
    output: 2.5,
    cacheRead: 0.2,
    cacheWrite: 0.5,
  });
  assert.deepEqual(resolveNativeSessionModelRates('composer-2.5-fast'), {
    input: 3,
    output: 15,
    cacheRead: 0.5,
    cacheWrite: 3,
  });
  assert.deepEqual(resolveNativeSessionModelRates('gpt-5.3-codex-high'), {
    input: 1.75,
    output: 14,
    cacheRead: 0.175,
    cacheWrite: 1.75,
  });
  for (const grokModel of ['cursor-grok-4.6-high', 'grok-4.7-build', 'grok-4.5']) {
    assert.deepEqual(resolveNativeSessionModelRates(grokModel), {
      input: 2,
      output: 6,
      cacheRead: 0.5,
      cacheWrite: 2,
    });
  }

  // Unverified fast-mode variants, auto, and unknown future minor versions stay unpriced.
  for (const unpriced of [
    'auto',
    'gpt-5.6-sol-high-fast',
    'gpt-5.3-codex-fast',
    'grok-4.7-build-fast',
    'cursor-grok-4.6-high-fast',
    'claude-opus-5-9',
  ]) {
    assert.equal(resolveNativeSessionModelRates(unpriced), undefined, unpriced);
    assert.equal(
      estimateNativeSessionCostUsd(unpriced, {
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }),
      undefined,
      unpriced,
    );
  }
});

test('sums multi-turn Grok turn.completed per-turn USD costs without cumulative overwrite', () => {
  const events: NativeSessionEvent[] = [
    ev(1, 'turn.completed', {
      commandId: 'c1',
      status: 'completed',
      usage: {
        tokens: {
          inputTokens: 1_000_000,
          outputTokens: 10_000,
          totalTokens: 1_010_000,
          cachedReadTokens: 800_000,
          thoughtTokens: 4_000,
        },
        cost: { amount: 1.047798, currency: 'USD' },
        costUsd: 1.047798,
        modelUsage: {
          'grok-4.7-build': {
            inputTokens: 1_000_000,
            outputTokens: 10_000,
            cacheRead: 800_000,
            reasoningOutputTokens: 4_000,
            totalTokens: 1_010_000,
            modelCalls: 12,
            costUsd: 1.047798,
            providerReportedCostUsd: 1.047798,
          },
        },
      },
    }),
    ev(2, 'turn.completed', {
      commandId: 'c2',
      status: 'completed',
      usage: {
        tokens: {
          inputTokens: 500_000,
          outputTokens: 5_000,
          totalTokens: 505_000,
          cachedReadTokens: 400_000,
        },
        cost: { amount: 0.5, currency: 'USD' },
        costUsd: 0.5,
      },
    }),
  ];
  const analytics = deriveNativeSessionAnalytics({
    session: { runner: 'grok', model: 'grok-4.7-build' },
    events,
  });
  assert.equal(analytics.turnsWithUsage, 2);
  assert.equal(analytics.totalTokens, 1_515_000);
  assert.equal(analytics.costSource, 'reported');
  assert.ok(Math.abs((analytics.costUsd ?? 0) - 1.547798) < 1e-9);
});

test('excludes management tools from subagent spawn counting and tracks async lifecycle, inherited models, activity, and zero double-counting cost rollup', () => {
  for (const managementTool of [
    'manage_subagents',
    'define_subagent',
    'list_subagents',
    'send_message',
    'kill_subagent',
    'wait_agent',
    'send_input',
    'close_agent',
  ]) {
    assert.equal(isSubagentToolCall({ name: managementTool }), false, managementTool);
  }
  for (const spawnTool of [
    'Agent',
    'Task',
    'invoke_subagent',
    'spawn_agent',
    'subagent',
    'default_api:invoke_subagent',
    'mcp__fleet__spawn_agent',
  ]) {
    assert.equal(isSubagentToolCall({ name: spawnTool }), true, spawnTool);
  }

  const childId = '11111111-2222-4333-8444-555555555555';
  const events: NativeSessionEvent[] = [
    ev(1, 'session.started', { data: { model: 'gemini-4-neon-high' } }),
    // Management tool calls MUST NEVER be counted as subagents.
    ev(2, 'tool.started', { nativeId: 'm-1', tool: { name: 'manage_subagents' } }),
    ev(3, 'tool.completed', {
      nativeId: 'm-1',
      tool: { name: 'manage_subagents', status: 'completed' },
    }),
    ev(4, 'tool.started', { nativeId: 'm-2', tool: { name: 'define_subagent' } }),
    ev(5, 'tool.completed', {
      nativeId: 'm-2',
      tool: { name: 'define_subagent', status: 'completed' },
    }),
    // Async spawn tool starts and returns an async child handle.
    ev(6, 'tool.started', {
      nativeId: 'call_spawn_1',
      at: '2026-12-07T00:00:10.000Z',
      tool: {
        name: 'invoke_subagent',
        input: {
          TypeName: 'self',
          Role: 'Protocol Verification Worker',
          Model: 'inherit',
          Prompt: 'Verify cross-runner protocol contracts.',
        },
      },
    }),
    ev(7, 'tool.completed', {
      nativeId: 'call_spawn_1',
      at: '2026-12-07T00:00:11.000Z',
      tool: { name: 'invoke_subagent', status: 'completed' },
      data: { asyncSubagent: true, childSessionId: childId },
    }),
    ev(8, 'subagent.started', {
      nativeId: childId,
      at: '2026-12-07T00:00:11.000Z',
      subagent: {
        id: childId,
        childSessionId: childId,
        spawnToolCallId: 'call_spawn_1',
        label: 'Protocol Verification Worker',
        agentType: 'self',
        model: 'inherit',
        modelInherited: true,
        currentActivity: 'Generating',
        async: true,
      },
    }),
    // Child-scoped tool updates live activity without inflating subagentCount.
    ev(9, 'tool.started', {
      nativeId: `${childId}:call_read_1`,
      at: '2026-12-07T00:00:14.000Z',
      tool: { name: 'read_file', kind: 'file-read' },
      data: { subagentId: childId },
    }),
    // Parent turn completes while async child is still running -> child MUST stay active!
    ev(10, 'turn.completed', {
      commandId: 'c1',
      at: '2026-12-07T00:00:15.000Z',
      status: 'completed',
      usage: {
        tokens: {
          inputTokens: 100_000,
          outputTokens: 10_000,
          totalTokens: 110_000,
        },
      },
    }),
  ];

  const midRun = deriveNativeSessionAnalytics({
    session: { runner: 'antigravity', model: undefined, observedModel: undefined, state: 'idle' },
    events,
  });
  assert.equal(midRun.subagentCount, 1);
  assert.equal(midRun.activeSubagentCount, 1);
  assert.equal(midRun.subagents.length, 1);
  const runningChild = midRun.subagents[0]!;
  assert.equal(runningChild.status, 'running');
  assert.equal(runningChild.async, true);
  assert.equal(runningChild.childSessionId, childId);
  assert.equal(runningChild.model, 'gemini-4-neon-high');
  assert.equal(runningChild.modelInherited, true);
  assert.equal(runningChild.currentActivity, 'Reading file');
  assert.equal(isSubagentActiveInSession(runningChild, 'idle'), true);
  assert.equal(isSubagentActiveInSession(runningChild, 'closed'), false);
  assert.equal(formatSubagentModelLabel(runningChild), 'gemini-4-neon-high (inherited)');

  const activitySummary = formatSubagentActivitySummary(
    runningChild,
    Date.parse('2026-12-07T00:01:00.000Z'),
  );
  assert.equal(activitySummary.primaryLabel, 'self: Protocol Verification Worker');
  assert.equal(activitySummary.modelLabel, 'gemini-4-neon-high');
  assert.equal(activitySummary.activityLabel, 'Reading file');
  assert.equal(activitySummary.elapsedLabel, '50s');

  // Child finishes with separate child ledger (`usageIncludedInParent: false`) and second child
  // reports parent-inclusive usage (`usageIncludedInParent: true`): only the unincluded child rolls
  // into session totalTokens & costUsd (zero double-counting!).
  const completedEvents: NativeSessionEvent[] = [
    ...events,
    ev(11, 'subagent.updated', {
      nativeId: childId,
      at: '2026-12-07T00:00:30.000Z',
      subagent: {
        id: childId,
        childSessionId: childId,
        currentActivity: 'Generating',
        usage: {
          inputTokens: 20_000,
          outputTokens: 2_000,
          tokens: 22_000,
          costUsd: 0.05,
          usageIncludedInParent: false,
        },
      },
    }),
    ev(12, 'subagent.completed', {
      nativeId: childId,
      at: '2026-12-07T00:00:45.000Z',
      subagent: {
        id: childId,
        childSessionId: childId,
        model: 'gemini-4-neon-high',
        usage: {
          inputTokens: 50_000,
          outputTokens: 5_000,
          tokens: 55_000,
          costUsd: 0.12,
          usageIncludedInParent: false,
        },
      },
    }),
    ev(13, 'subagent.completed', {
      nativeId: 'sa-included',
      at: '2026-12-07T00:00:50.000Z',
      subagent: {
        id: 'sa-included',
        label: 'Parent-billed helper',
        model: 'claude-sonnet-4-6',
        usage: {
          inputTokens: 10_000,
          outputTokens: 2_000,
          tokens: 12_000,
          costUsd: 0.06,
          usageIncludedInParent: true,
        },
      },
    }),
  ];

  const finalAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'claude', model: 'claude-sonnet-4-6', state: 'idle' },
    events: completedEvents,
  });
  assert.equal(finalAnalytics.subagentCount, 2);
  assert.equal(finalAnalytics.activeSubagentCount, 0);
  // Subagent breakdown shows BOTH children: 55k + 12k = 67k tok, $0.12 + $0.06 = $0.18.
  assert.equal(finalAnalytics.subagentTokensTotal, 67_000);
  assert.ok(Math.abs((finalAnalytics.subagentCostUsdTotal ?? 0) - 0.18) < 1e-9);
  // Session totals include parent (110k) + ONLY unincluded child (55k) = 165k (never double-counts
  // intermediate subagent.updated 22k or parent-inclusive 12k!).
  assert.equal(finalAnalytics.totalTokens, 165_000);
  // Parent estimated cost (0.1M * $3 + 0.01M * $15 = $0.45) + unincluded child ($0.12) = $0.57.
  assert.ok(Math.abs((finalAnalytics.costUsd ?? 0) - 0.57) < 1e-9);
});

test('deriveNativeSessionAnalytics preserves evicted subagent usage and marks unfinished children failed on session.closed', () => {
  const events: NativeSessionEvent[] = [
    ev(1, 'session.started', {
      at: '2026-12-07T00:00:00.000Z',
      data: { model: 'gemini-4-neon-high' },
    }),
  ];
  let seq = 1;
  // Spawn & complete 26 subagents (exceeding the 24-row detail cap).
  // Child 1 is unincluded ($0.10, 10k tokens); Child 2 is parent-included ($0.05, 5k tokens).
  // Both get evicted when children 25 and 26 arrive.
  for (let i = 1; i <= 26; i += 1) {
    const included = i === 2;
    const tokens = included ? 5_000 : 10_000;
    const costUsd = included ? 0.05 : 0.1;
    events.push(
      ev(++seq, 'subagent.completed', {
        nativeId: `sa-${i}`,
        at: new Date(Date.UTC(2026, 11, 7, 0, 0, i)).toISOString(),
        subagent: {
          id: `sa-${i}`,
          label: `Worker ${i}`,
          model: 'gemini-4-neon-high',
          usage: {
            inputTokens: tokens,
            outputTokens: 0,
            tokens,
            costUsd,
            usageIncludedInParent: included,
          },
        },
      }),
    );
  }
  const afterEviction = deriveNativeSessionAnalytics({
    session: { runner: 'antigravity', model: 'gemini-4-neon-high', state: 'idle' },
    events,
  });
  assert.equal(afterEviction.subagentCount, 26);
  assert.equal(afterEviction.subagents.length, 24);
  // All 26 children accounted for in subagent totals: 25 * 10k + 5k = 255k, 25 * 0.10 + 0.05 = $2.55.
  assert.equal(afterEviction.subagentTokensTotal, 255_000);
  assert.ok(Math.abs((afterEviction.subagentCostUsdTotal ?? 0) - 2.55) < 1e-9);
  // Session totals exclude the parent-included evicted child #2: 25 * 10k = 250k, $2.50.
  assert.equal(afterEviction.totalTokens, 250_000);
  assert.ok(Math.abs((afterEviction.costUsd ?? 0) - 2.5) < 1e-9);

  // Normal session.closed settles still-running async children as 'failed' (never 'completed').
  const closedEvents: NativeSessionEvent[] = [
    ev(1, 'subagent.started', {
      nativeId: 'sa-unfinished',
      at: '2026-12-07T00:00:01.000Z',
      subagent: {
        id: 'sa-unfinished',
        label: 'Dangling worker',
        async: true,
        currentActivity: 'Running command',
      },
    }),
    ev(2, 'session.closed', {
      at: '2026-12-07T00:00:30.000Z',
    }),
  ];
  const closedAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'antigravity', state: 'closed' },
    events: closedEvents,
  });
  assert.equal(closedAnalytics.activeSubagentCount, 0);
  assert.equal(closedAnalytics.subagents[0]?.status, 'failed');
  assert.equal(closedAnalytics.subagents[0]?.currentActivity, undefined);

  // Active subagents are never evicted into evictedSubagentTotals while running, and
  // estimated child costs (`costEstimated: true`) keep session cost labeled `'estimated'`.
  const activeEvictionEvents: NativeSessionEvent[] = [
    ev(1, 'subagent.started', {
      nativeId: 'sa-long-lived',
      at: '2026-12-07T00:00:00.000Z',
      subagent: {
        id: 'sa-long-lived',
        label: 'Long-lived worker',
        async: true,
        usage: {
          inputTokens: 10_000,
          outputTokens: 1_000,
          tokens: 11_000,
          costUsd: 0.05,
          costEstimated: true,
          usageIncludedInParent: false,
        },
      },
    }),
  ];
  let activeSeq = 1;
  for (let i = 1; i <= 26; i += 1) {
    activeEvictionEvents.push(
      ev(++activeSeq, 'subagent.completed', {
        nativeId: `sa-short-${i}`,
        at: new Date(Date.UTC(2026, 11, 7, 0, 0, i)).toISOString(),
        subagent: {
          id: `sa-short-${i}`,
          label: `Short ${i}`,
          usage: {
            inputTokens: 1_000,
            outputTokens: 0,
            tokens: 1_000,
            costUsd: 0.01,
            usageIncludedInParent: false,
          },
        },
      }),
    );
  }
  activeEvictionEvents.push(
    ev(++activeSeq, 'subagent.completed', {
      nativeId: 'sa-long-lived',
      at: '2026-12-07T00:01:00.000Z',
      subagent: {
        id: 'sa-long-lived',
        label: 'Long-lived worker',
        async: true,
        usage: {
          inputTokens: 20_000,
          outputTokens: 2_000,
          tokens: 22_000,
          costUsd: 0.1,
          costEstimated: true,
          usageIncludedInParent: false,
        },
      },
    }),
  );
  const longLivedAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'antigravity', model: 'gemini-4-neon-high', state: 'idle' },
    events: activeEvictionEvents,
  });
  // Total = 26 * 1k + 22k = 48k (never double-counted sa-long-lived's 11k!), count = 27.
  assert.equal(longLivedAnalytics.subagentCount, 27);
  assert.equal(longLivedAnalytics.totalTokens, 48_000);
  assert.ok(Math.abs((longLivedAnalytics.costUsd ?? 0) - 0.36) < 1e-9);
  assert.equal(longLivedAnalytics.costSource, 'estimated');

  // >24 simultaneously running children: evicting a running child and later receiving an
  // activity-only update preserves its tokens/cost, activeSubagentCount stays accurate while
  // evicted, and cumulative completion replaces without double-counting or count inflation.
  const overflowRunningEvents: NativeSessionEvent[] = [];
  for (let i = 1; i <= 25; i += 1) {
    overflowRunningEvents.push(
      ev(i, 'subagent.started', {
        nativeId: `run-${i}`,
        at: new Date(Date.UTC(2026, 11, 7, 0, 0, i)).toISOString(),
        subagent: {
          id: `run-${i}`,
          label: `Runner ${i}`,
          async: true,
          usage: {
            inputTokens: i === 1 ? 10_000 : 1_000,
            outputTokens: 0,
            tokens: i === 1 ? 10_000 : 1_000,
            costUsd: i === 1 ? 0.05 : 0.01,
            usageIncludedInParent: false,
          },
        },
      }),
    );
  }
  // Even while run-1 is evicted, activeSubagentCount reflects ALL 25 active children.
  const allActiveAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'antigravity', model: 'gemini-4-neon-high', state: 'idle' },
    events: overflowRunningEvents,
  });
  assert.equal(allActiveAnalytics.activeSubagentCount, 25);

  // Activity-only update for evicted run-1 restores its 10k tokens & $0.05 before folding.
  overflowRunningEvents.push(
    ev(26, 'subagent.updated', {
      nativeId: 'run-1',
      at: '2026-12-07T00:01:30.000Z',
      subagent: {
        id: 'run-1',
        currentActivity: 'Editing file',
        async: true,
      },
    }),
  );
  const afterActivityUpdate = deriveNativeSessionAnalytics({
    session: { runner: 'antigravity', model: 'gemini-4-neon-high', state: 'idle' },
    events: overflowRunningEvents,
  });
  assert.equal(afterActivityUpdate.subagentCount, 25);
  assert.equal(afterActivityUpdate.totalTokens, 24_000 + 10_000);
  assert.ok(Math.abs((afterActivityUpdate.costUsd ?? 0) - (0.24 + 0.05)) < 1e-9);

  overflowRunningEvents.push(
    ev(27, 'subagent.completed', {
      nativeId: 'run-1',
      at: '2026-12-07T00:02:00.000Z',
      subagent: {
        id: 'run-1',
        label: 'Runner 1',
        async: true,
        usage: {
          inputTokens: 25_000,
          outputTokens: 0,
          tokens: 25_000,
          costUsd: 0.12,
          usageIncludedInParent: false,
        },
      },
    }),
  );
  // Management updateOnly event for an unknown/evicted child must NOT increment subagentCount.
  overflowRunningEvents.push(
    ev(28, 'subagent.completed', {
      nativeId: 'unknown-evicted-child',
      at: '2026-12-07T00:02:05.000Z',
      subagent: {
        id: 'unknown-evicted-child',
        childSessionId: 'unknown-evicted-child',
        async: true,
        updateOnly: true,
      },
    }),
  );
  const overflowAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'antigravity', model: 'gemini-4-neon-high', state: 'idle' },
    events: overflowRunningEvents,
  });
  assert.equal(overflowAnalytics.subagentCount, 25);
  assert.equal(overflowAnalytics.totalTokens, 24_000 + 25_000);
  assert.ok(Math.abs((overflowAnalytics.costUsd ?? 0) - (0.24 + 0.12)) < 1e-9);

  // Priced parent + unpriced unincluded child marks session cost unavailable (never hides child cost).
  const unpricedChildAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'antigravity', model: 'gemini-4-neon-high', state: 'idle' },
    events: [
      ev(1, 'turn.usage', {
        usage: { inputTokens: 10_000, outputTokens: 1_000, costUsd: 0.1 },
      }),
      ev(2, 'subagent.completed', {
        nativeId: 'sa-unpriced-child',
        subagent: {
          id: 'sa-unpriced-child',
          label: 'Custom model child',
          model: 'custom-unpriced-model',
          usage: {
            inputTokens: 8_000,
            outputTokens: 2_000,
            tokens: 10_000,
            usageIncludedInParent: false,
          },
        },
      }),
    ],
  });
  assert.equal(unpricedChildAnalytics.costSource, 'unavailable');
  assert.equal(unpricedChildAnalytics.costUsd, undefined);
  assert.equal(unpricedChildAnalytics.totalTokens, 21_000);

  // Unpriced parent tokens + priced child keeps session cost unavailable (never reports child-only
  // cost as the full session cost), while retaining subagentCostUsdTotal.
  const unpricedParentAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'cursor', model: 'auto-unpriced', state: 'idle' },
    events: [
      ev(1, 'turn.usage', {
        usage: { inputTokens: 50_000, outputTokens: 5_000 },
      }),
      ev(2, 'subagent.completed', {
        nativeId: 'sa-priced',
        subagent: {
          id: 'sa-priced',
          label: 'Helper',
          usage: { tokens: 5_000, costUsd: 0.04, usageIncludedInParent: false },
        },
      }),
    ],
  });
  assert.equal(unpricedParentAnalytics.costSource, 'unavailable');
  assert.equal(unpricedParentAnalytics.costUsd, undefined);
  assert.equal(unpricedParentAnalytics.subagentCostUsdTotal, 0.04);

  // Generation boundary: reused spawn tool ID across generations creates 2 distinct children,
  // and legacy synchronous running row in an idle session is NOT counted as active.
  const genAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'claude', model: 'claude-sonnet-4-6', state: 'idle' },
    events: [
      ev(1, 'tool.started', {
        generation: 'gen-1',
        nativeId: 'call_reuse',
        tool: { name: 'Agent', input: { description: 'Gen 1 worker' } },
      }),
      ev(2, 'tool.started', {
        generation: 'gen-2',
        nativeId: 'call_reuse',
        tool: { name: 'Agent', input: { description: 'Gen 2 worker' } },
      }),
    ],
  });
  assert.equal(genAnalytics.subagentCount, 2);
  assert.equal(genAnalytics.activeSubagentCount, 0);
});

test('a session with a quoted turn cost is an estimate, not a reported charge', () => {
  const usage = { inputTokens: 1_000, outputTokens: 100, local: false };
  const derive = (...costs: { costUsd: number; costEstimated?: boolean }[]) =>
    deriveNativeSessionAnalytics({
      session: baseSession,
      events: costs.map((cost, index) =>
        ev(index + 1, 'turn.usage', { commandId: `c${index}`, usage: { ...usage, ...cost } }),
      ),
    });
  const reported = derive({ costUsd: 0.1 }, { costUsd: 0.2 });
  assert.equal(reported.costSource, 'reported');
  const quoted = derive({ costUsd: 0.1, costEstimated: true }, { costUsd: 0.2 });
  assert.equal(quoted.costSource, 'estimated');
  assert.ok(Math.abs((quoted.costUsd ?? 0) - 0.3) < 1e-9);
  assert.equal(quoted.compactCostLabel?.startsWith('~'), true);
});

test('a model change keeps the tokens already used at the price of the model they ran on', () => {
  const turn = (sequence: number) =>
    ev(sequence, 'turn.completed', {
      commandId: `c${sequence}`,
      status: 'completed',
      usage: { tokens: { inputTokens: 100_000, outputTokens: 10_000, totalTokens: 110_000 } },
    });
  const cost = (model: string, events: NativeSessionEvent[]) =>
    deriveNativeSessionAnalytics({ session: { runner: 'claude', model }, events }).costUsd ?? 0;
  const from = 'claude-sonnet-4-6';
  const to = 'claude-opus-4-6';
  const switched = ev(2, 'model.switched', { data: { fromModel: from, toModel: to } });
  const [before, after] = [cost(from, [turn(1)]), cost(to, [turn(1)])];
  assert.notEqual(before, after);
  assert.ok(Math.abs(cost(to, [turn(1), switched]) - before) < 1e-9);
  assert.ok(Math.abs(cost(to, [turn(1), switched, turn(3)]) - (before + after)) < 1e-9);
});
