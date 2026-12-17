import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  liveSessionUsageFromAnalytics,
  type NativeSessionEvent,
  type NativeSessionInfo,
} from '@farmslot/protocol';

import { acpTurnTokens, acpUsageUpdate } from './acp-usage.js';
import { ClaudeTurnUsageTracker } from './claude-usage.js';
import { CodexSessionUsageTracker } from './codex-usage.js';
import { NativeWorkerHistory, noWorkerEvents } from './worker-history.js';

function sessionInfo(runner: string, model: string): NativeSessionInfo {
  return {
    id: `sess-${runner}`,
    generation: 'gen-1',
    hostPid: 123,
    runner,
    model,
    nativeSessionId: `${runner}-conv-1`,
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'local',
    accountContextId: 'account-1',
    cwd: '/tmp/workspace',
    executable: '/bin/false',
    version: '1',
    mode: 'default',
    accountMode: 'native',
    workerManaged: true,
    workerLeaseId: 'lease-1',
    state: 'running',
    processStopped: false,
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: false,
      questions: false,
      interrupt: true,
      resume: true,
    },
  };
}

function observeEvents(
  runner: string,
  model: string,
  events: Array<Omit<NativeSessionEvent, 'sequence' | 'sessionId' | 'generation' | 'at'>>,
) {
  const history = new NativeWorkerHistory();
  const info = sessionInfo(runner, model);
  history.observe({ info });
  events.forEach((event, index) => {
    history.observe({
      event: {
        sequence: index + 1,
        at: `2026-12-10T00:00:${String(index + 1).padStart(2, '0')}.000Z`,
        sessionId: info.id,
        generation: info.generation,
        ...event,
      },
    });
  });
  return history.read('lease-1', noWorkerEvents, [], undefined, 10, 'gen-1');
}

test('Claude tracker adapts multi-block assistant deltas and result total_cost_usd into standardized LiveSessionUsage without double-counting', () => {
  const tracker = new ClaudeTurnUsageTracker();
  const events: Array<Omit<NativeSessionEvent, 'sequence' | 'sessionId' | 'generation' | 'at'>> =
    [];

  // Same message.id emitted twice (text block then tool_use block) with growing output_tokens.
  const step1a = tracker.observeAssistantMessage({
    id: 'msg_01',
    model: 'claude-sonnet-5',
    usage: {
      input_tokens: 1000,
      output_tokens: 40,
      cache_read_input_tokens: 4000,
      cache_creation_input_tokens: 200,
    },
  });
  assert.ok(step1a);
  events.push({
    type: 'turn.usage',
    commandId: 'cmd-1',
    turnId: 'turn-1',
    usage: step1a.usage,
    data: { model: step1a.model },
  });

  const step1b = tracker.observeAssistantMessage({
    id: 'msg_01',
    model: 'claude-sonnet-5',
    usage: {
      input_tokens: 1000,
      output_tokens: 140,
      cache_read_input_tokens: 4000,
      cache_creation_input_tokens: 200,
    },
  });
  assert.ok(step1b);
  assert.equal(step1b.usage.inputTokens, undefined);
  assert.equal(step1b.usage.outputTokens, 100);
  events.push({
    type: 'turn.usage',
    commandId: 'cmd-1',
    turnId: 'turn-1',
    usage: step1b.usage,
    data: { model: step1b.model },
  });

  // Mid-turn snapshot before `result`: reference-rate estimated cost is already available live!
  const midPage = observeEvents('claude', 'claude-sonnet-5', events);
  const midLive = liveSessionUsageFromAnalytics(midPage.analytics, {
    runner: 'claude',
    runnerSessionId: 'claude-conv-1',
    nativeSessionId: 'sess-claude',
    role: 'dev',
    model: 'claude-sonnet-5',
  });
  assert.ok(midLive);
  assert.equal(midLive.available, true);
  assert.equal(midLive.final, false);
  assert.equal(midLive.inputTokens, 1000);
  assert.equal(midLive.outputTokens, 140);
  assert.equal(midLive.cacheReadTokens, 4000);
  assert.equal(midLive.cacheWriteTokens, 200);
  assert.equal(midLive.costSource, 'estimated');
  assert.ok(midLive.costUsd !== null && midLive.costUsd > 0);

  // Result frame arrives with exact provider-reported total_cost_usd -> captured without double-counting tokens.
  const resultUsage = tracker.observeResult({
    total_cost_usd: 0.045,
    usage: {
      input_tokens: 1000,
      output_tokens: 140,
      cache_read_input_tokens: 4000,
      cache_creation_input_tokens: 200,
    },
  });
  assert.ok(resultUsage);
  events.push({
    type: 'turn.completed',
    commandId: 'cmd-1',
    turnId: 'turn-1',
    status: 'completed',
    usage: resultUsage,
  });

  const endPage = observeEvents('claude', 'claude-sonnet-5', events);
  const endLive = liveSessionUsageFromAnalytics(endPage.analytics, {
    runner: 'claude',
    runnerSessionId: 'claude-conv-1',
    nativeSessionId: 'sess-claude',
    role: 'dev',
    model: 'claude-sonnet-5',
  });
  assert.ok(endLive);
  assert.equal(endLive.inputTokens, 1000);
  assert.equal(endLive.outputTokens, 140);
  assert.equal(endLive.costUsd, 0.045);
  assert.equal(endLive.costSource, 'reported');
});

test('Codex tracker adapts cumulative thread/tokenUsage/updated and token_count notifications into standardized LiveSessionUsage', () => {
  const tracker = new CodexSessionUsageTracker();
  const delta1 = tracker.observeNotification('thread/tokenUsage/updated', {
    tokenUsage: {
      total: {
        inputTokens: 500_000,
        cachedInputTokens: 400_000,
        outputTokens: 50_000,
        reasoningOutputTokens: 10_000,
        totalTokens: 550_000,
      },
    },
  });
  assert.ok(delta1);
  // OpenAI cached tokens sit inside inputTokens; uncached input is 100k, cacheRead is 400k.
  assert.equal(delta1.inputTokens, 100_000);
  assert.equal(delta1.cacheReadTokens, 400_000);
  assert.equal(delta1.outputTokens, 50_000);

  // Second cumulative notification (legacy token_count shape) grows totals cleanly.
  const delta2 = tracker.observeNotification('codex/event/token_count', {
    msg: {
      info: {
        total_token_usage: {
          input_tokens: 700_000,
          cached_input_tokens: 500_000,
          output_tokens: 70_000,
          reasoning_output_tokens: 15_000,
          total_tokens: 770_000,
        },
      },
    },
  });
  assert.ok(delta2);
  assert.equal(delta2.inputTokens, 100_000);
  assert.equal(delta2.cacheReadTokens, 100_000);
  assert.equal(delta2.outputTokens, 20_000);

  const page = observeEvents('codex', 'gpt-5.3-codex', [
    { type: 'turn.usage', commandId: 'c1', usage: delta1, data: { model: 'gpt-5.3-codex' } },
    { type: 'turn.usage', commandId: 'c1', usage: delta2, data: { model: 'gpt-5.3-codex' } },
  ]);
  const live = liveSessionUsageFromAnalytics(page.analytics, {
    runner: 'codex',
    runnerSessionId: 'codex-conv-1',
    nativeSessionId: 'sess-codex',
    role: 'dev',
    model: 'gpt-5.3-codex',
  });
  assert.ok(live);
  assert.equal(live.available, true);
  assert.equal(live.costSource, 'estimated');
  // 200k uncached * $1.75/1M + 500k cached * $0.175/1M + 70k output * $14/1M = 0.35 + 0.0875 + 0.98 = 1.4175
  assert.equal(live.costUsd, 1.4175);
});

test('Pi and ACP/Cursor events adapt into standardized LiveSessionUsage including explicit available:false when silent', () => {
  // Pi reported cost across multiple turns.
  const piPage = observeEvents('pi', 'openai/gpt-5.4', [
    {
      type: 'turn.usage',
      commandId: 'c1',
      usage: { inputTokens: 20_000, outputTokens: 2_000, costUsd: 0.12, local: false },
    },
    {
      type: 'turn.usage',
      commandId: 'c2',
      usage: { inputTokens: 30_000, outputTokens: 3_000, costUsd: 0.18, local: false },
    },
  ]);
  const piLive = liveSessionUsageFromAnalytics(piPage.analytics, {
    runner: 'pi',
    runnerSessionId: 'pi-conv-1',
    role: 'dev',
  });
  assert.ok(piLive);
  assert.equal(piLive.available, true);
  assert.equal(piLive.costUsd, 0.3);
  assert.equal(piLive.costSource, 'reported');

  // ACP mid-turn cumulative usage_update + prompt response tokens (no double-count, no dropped tokens).
  const midAcp = acpUsageUpdate(
    {},
    { used: 4000, size: 200000, cost: { amount: 0.25, currency: 'USD' } },
  );
  const finalTokens = acpTurnTokens({
    usage: { inputTokens: 3500, outputTokens: 500, totalTokens: 4000 },
  });
  const acpPage = observeEvents('cursor', 'composer-2.5', [
    { type: 'turn.usage', commandId: 'c1', usage: midAcp },
    {
      type: 'turn.completed',
      commandId: 'c1',
      status: 'completed',
      usage: { ...midAcp, cost: { amount: 0.31, currency: 'USD' }, tokens: finalTokens },
    },
  ]);
  const acpLive = liveSessionUsageFromAnalytics(acpPage.analytics, {
    runner: 'cursor',
    runnerSessionId: 'cursor-conv-1',
    role: 'review',
  });
  assert.ok(acpLive);
  assert.equal(acpLive.available, true);
  assert.equal(acpLive.costUsd, 0.31);
  assert.equal(acpLive.totalTokens, 4000);

  // Silent Cursor session with completed turns and zero usage events -> explicit available: false.
  const silentCursorPage = observeEvents('cursor', 'composer-2.5', [
    { type: 'turn.completed', commandId: 'c1', status: 'completed' },
  ]);
  const silentCursorLive = liveSessionUsageFromAnalytics(silentCursorPage.analytics, {
    runner: 'cursor',
    runnerSessionId: 'cursor-silent',
    role: 'dev',
  });
  assert.ok(silentCursorLive);
  assert.equal(silentCursorLive.available, false);
  assert.equal(silentCursorLive.costUsd, null);
  assert.equal(silentCursorLive.costSource, 'unavailable');
});
