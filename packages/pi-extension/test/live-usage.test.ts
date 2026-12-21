import assert from 'node:assert/strict';
import { test } from 'node:test';

import { LiveTelemetryTracker, toLiveSessionUsage } from '../src/index.js';

test('toLiveSessionUsage adapts Pi LiveTelemetryTracker snapshots into the standardized contract', () => {
  let now = 1_000;
  const tracker = new LiveTelemetryTracker({ now: () => now });
  tracker.reset([], {
    cwd: '/tmp/workspace',
    model: { id: 'gpt-5.4', provider: 'openai', contextWindow: 200_000 },
  });

  // Before any turn completes, nothing is emitted.
  assert.equal(toLiveSessionUsage(tracker.getSnapshot(), { runnerSessionId: 'pi-1' }), null);

  tracker.onTurnStart();
  now += 500;
  tracker.onTurnEnd({
    type: 'turn_end',
    turnIndex: 0,
    message: {
      role: 'assistant',
      usage: {
        input: 10_000,
        output: 1_500,
        cacheRead: 2_000,
        cacheWrite: 500,
        cost: { total: 0.14 },
      },
    },
  });

  const live = toLiveSessionUsage(tracker.getSnapshot(), {
    runnerSessionId: 'pi-1',
    role: 'dev',
    observedAt: '2026-12-10T00:01:00.000Z',
  });
  assert.ok(live);
  assert.equal(live.final, false);
  assert.equal(live.available, true);
  assert.equal(live.runner, 'pi');
  assert.equal(live.sessionKey, JSON.stringify(['pi', 'pi-1']));
  assert.equal(live.inputTokens, 10_000);
  assert.equal(live.outputTokens, 1_500);
  assert.equal(live.cacheReadTokens, 2_000);
  assert.equal(live.cacheWriteTokens, 500);
  assert.equal(live.totalTokens, 14_000);
  assert.equal(live.turns, 1);
  assert.equal(live.costUsd, 0.14);
  assert.equal(live.costSource, 'reported');
});

test('toLiveSessionUsage distinguishes local-free ($0), unpriced remote (null), and unavailable (available:false)', () => {
  // Local/free provider -> explicit $0.00 local-free.
  const localTracker = new LiveTelemetryTracker();
  localTracker.reset([], {
    cwd: '/tmp/workspace',
    model: { id: 'qwen-local', provider: 'ollama', contextWindow: 64_000 },
  });
  localTracker.onTurnEnd({
    type: 'turn_end',
    turnIndex: 0,
    message: {
      role: 'assistant',
      usage: { input: 2_000, output: 400, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
    },
  });
  const localLive = toLiveSessionUsage(localTracker.getSnapshot(), {
    runnerSessionId: 'pi-local',
    observedAt: '2026-12-10T00:01:00.000Z',
  });
  assert.ok(localLive);
  assert.equal(localLive.available, true);
  assert.equal(localLive.costUsd, 0);
  assert.equal(localLive.costSource, 'local-free');

  // Unpriced remote OpenAI-compatible provider reporting cost: 0 -> costUsd: null (never fake $0).
  const unpricedTracker = new LiveTelemetryTracker();
  unpricedTracker.reset([], {
    cwd: '/tmp/workspace',
    model: { id: 'custom-remote-model', provider: 'openai-compat', contextWindow: 128_000 },
  });
  unpricedTracker.onTurnEnd({
    type: 'turn_end',
    turnIndex: 0,
    message: {
      role: 'assistant',
      usage: { input: 8_000, output: 1_200, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
    },
  });
  const unpricedLive = toLiveSessionUsage(unpricedTracker.getSnapshot(), {
    runnerSessionId: 'pi-remote',
    observedAt: '2026-12-10T00:01:00.000Z',
  });
  assert.ok(unpricedLive);
  assert.equal(unpricedLive.available, true);
  assert.equal(unpricedLive.costUsd, null);
  assert.equal(unpricedLive.costSource, 'unavailable');

  // Turns without any usage reported -> explicit available: false.
  const silentTracker = new LiveTelemetryTracker();
  silentTracker.reset([], {
    cwd: '/tmp/workspace',
    model: { id: 'silent-model', provider: 'openai-compat', contextWindow: 128_000 },
  });
  silentTracker.onTurnEnd({ type: 'turn_end', turnIndex: 0, message: { role: 'assistant' } });
  const unavailableLive = toLiveSessionUsage(silentTracker.getSnapshot(), {
    runnerSessionId: 'pi-silent',
    observedAt: '2026-12-10T00:01:00.000Z',
  });
  assert.ok(unavailableLive);
  assert.equal(unavailableLive.available, false);
  assert.equal(unavailableLive.costUsd, null);
  assert.equal(unavailableLive.costSource, 'unavailable');
});

test('a LiteLLM cost Pi quoted from its own model prices is an estimate, not a reported charge', () => {
  const source = (provider: string, totalFromProvider?: boolean) => {
    const tracker = new LiveTelemetryTracker();
    tracker.reset([], {
      cwd: '/tmp/workspace',
      model: { id: 'deepseek-v4p1-flash-1214', provider, contextWindow: 128_000 },
    });
    const cost = { total: 0.233949246, ...(totalFromProvider ? { totalFromProvider } : {}) };
    tracker.onTurnEnd({
      type: 'turn_end',
      turnIndex: 0,
      message: {
        role: 'assistant',
        usage: { input: 266_381, output: 69_164, cacheRead: 25_415_616, cacheWrite: 0, cost },
      },
    });
    const live = toLiveSessionUsage(tracker.getSnapshot(), { runnerSessionId: 'pi-1' });
    assert.equal(live?.costUsd, 0.233949246);
    return live?.costSource;
  };
  assert.equal(source('litellm'), 'estimated');
  assert.equal(source('litellm', true), 'reported');
  assert.equal(source('openai'), 'reported');
});

test('each turn is quoted by the provider that served it, live or restored', () => {
  const model = (provider: string) => ({ id: 'm', provider, contextWindow: 128_000 });
  const turn = (provider: string, total: number) => ({
    role: 'assistant',
    provider,
    usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total } },
  });
  // The session now runs on `current`; its restored history came from the turn's own provider.
  const quoted = (current: string, restored: string, live: string) => {
    const tracker = new LiveTelemetryTracker();
    tracker.reset([{ type: 'message', message: turn(restored, 0.1) }], {
      cwd: '/tmp/workspace',
      model: model(current),
    });
    tracker.onTurnEnd({ type: 'turn_end', turnIndex: 1, message: turn(live, 0.02) });
    return Number(tracker.getSnapshot().sessionUsage.quotedCostUsd.toFixed(9));
  };
  assert.equal(quoted('openai', 'litellm', 'openai'), 0.1);
  assert.equal(quoted('litellm', 'openai', 'litellm'), 0.02);
  assert.equal(quoted('openai', 'openai', 'openai'), 0);
});

test('restored turns that name no provider are read as served by the session being restored', () => {
  const tracker = new LiveTelemetryTracker();
  const restore = (provider: string) => {
    const usage = { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0.1 } };
    tracker.reset([{ type: 'message', message: { role: 'assistant', usage } }], {
      cwd: '/tmp/workspace',
      model: { id: 'm', provider, contextWindow: 128_000 },
    });
    return tracker.getSnapshot().sessionUsage.quotedCostUsd;
  };
  assert.equal(restore('litellm'), 0.1);
  assert.equal(restore('openai'), 0, 'the reused tracker drops the last session provider');
});
