import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { acpAdapters, setup, until } from './acp.test-support.js';
import { antigravityNativeAdapter } from './antigravity.js';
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
