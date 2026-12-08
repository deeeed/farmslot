import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { acpAdapters, setup, until } from './acp.test-support.js';
import { antigravityNativeAdapter } from './antigravity.js';
import { grokNativeAdapter } from './grok.js';
import type { NativeEventInput } from './types.js';

for (const [runner, adapter] of [
  ...acpAdapters,
  ['antigravity', antigravityNativeAdapter] as const,
]) {
  test(`${runner} ACP journals reported turn usage and leaves silent turns without it`, async () => {
    const f = setup();
    const events: NativeEventInput[] = [];
    const completed = () => events.filter((event) => event.type === 'turn.completed');
    // Antigravity uses its existing provider login rather than an ACP authenticate call.
    const env =
      runner === 'antigravity' ? { ...process.env, ACP_FIXTURE_EXISTING_LOGIN: '1' } : undefined;
    let session: Awaited<ReturnType<typeof adapter.start>> | undefined;
    try {
      session = await adapter.start({ ...f, env }, (event) => events.push(event));
      const accepted = () => events.filter((event) => event.type === 'command.accepted').length;
      await session.send('usage', 'c1');
      // The leading context reading has been handled, and no provider activity has arrived yet.
      await until(() => existsSync(join(f.cwd, 'context-delivered')));
      assert.equal(accepted(), 0);
      writeFileSync(join(f.cwd, 'proceed'), '');
      await until(() => completed().length === 1);
      // The verified Antigravity wire: per-turn tokens on the prompt result, context on usage_update.
      assert.deepEqual(completed()[0].usage, {
        tokens: {
          inputTokens: 13705,
          outputTokens: 25,
          totalTokens: 13730,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          thoughtTokens: 23,
        },
        context: { used: 13730, size: 1048576 },
        cost: { amount: 0.02, currency: 'USD' },
      });
      // A context reading alone is not acceptance; the agent's message is.
      assert.equal(accepted(), 1);

      await session.send('meta-usage', 'c2');
      await until(() => completed().length === 2);
      assert.deepEqual(completed()[1].usage, {
        tokens: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
      });

      await session.send('partial-usage', 'c3');
      await until(() => completed().length === 3);
      assert.equal(completed()[2].usage, undefined);

      // An agent that reports no usage keeps its earlier turn.completed shape.
      await session.send('plan', 'c4');
      await until(() => completed().length === 4);
      assert.equal('usage' in completed()[3], false);
      assert.deepEqual(completed()[3].data, { stopReason: 'end_turn' });
    } finally {
      await session?.close();
      f.cleanup();
    }
  });
}

test('grok ACP folds _x.ai/session/update turn_completed tokens, exact USD cost, and per-model usage', async () => {
  const f = setup();
  const events: NativeEventInput[] = [];
  const completed = () => events.filter((event) => event.type === 'turn.completed');
  let session: Awaited<ReturnType<typeof grokNativeAdapter.start>> | undefined;
  try {
    session = await grokNativeAdapter.start(f, (event) => events.push(event));

    await session.send('grok-turn-usage', 'c1');
    await until(() => completed().length === 1);
    assert.deepEqual(completed()[0].usage, {
      tokens: {
        inputTokens: 1_592_178,
        outputTokens: 11_459,
        totalTokens: 1_603_637,
        cachedReadTokens: 1_470_208,
        cachedWriteTokens: 0,
        thoughtTokens: 6_517,
      },
      cost: { amount: 1.047798, currency: 'USD' },
      costUsd: 1.047798,
      modelUsage: {
        'grok-4.7-build': {
          inputTokens: 1_500_000,
          outputTokens: 10_000,
          cacheCreation: 0,
          cacheRead: 1_400_000,
          reasoningOutputTokens: 6_000,
          totalTokens: 1_510_000,
          modelCalls: 20,
          costUsd: 1,
          providerReportedCostUsd: 1,
        },
        'grok-4.7-mini': {
          inputTokens: 92_178,
          outputTokens: 1_459,
          cacheCreation: 0,
          cacheRead: 70_208,
          reasoningOutputTokens: 517,
          totalTokens: 93_637,
          modelCalls: 3,
          costUsd: 0.047798,
          providerReportedCostUsd: 0.047798,
        },
      },
    });

    await session.send('grok-partial-usage', 'c2');
    await until(() => completed().length === 2);
    assert.deepEqual(completed()[1].usage, {
      tokens: {
        inputTokens: 200,
        outputTokens: 50,
        totalTokens: 250,
        cachedReadTokens: 100,
        thoughtTokens: 20,
      },
      modelUsage: {
        'grok-4.7-build': {
          inputTokens: 200,
          outputTokens: 50,
          cacheRead: 100,
          reasoningOutputTokens: 20,
          totalTokens: 250,
          modelCalls: 2,
          costUsd: null,
          providerReportedCostUsd: 0.125,
        },
      },
    });
  } finally {
    await session?.close();
    f.cleanup();
  }
});
