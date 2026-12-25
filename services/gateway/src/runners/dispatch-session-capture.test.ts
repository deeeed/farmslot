import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  captureRunnerSessionBeforePrompt,
  recaptureRunnerSessionMetadataIfMissing,
} from './dispatch-session-capture.js';
import { makeVars } from './test-fixtures.js';

test('only a runner that got its task at launch is polled before the prompt', async () => {
  const polled: string[] = [];
  const bound = { runnerSessionId: 'session-1', runnerSessionPath: '/sessions/session-1.jsonl' };
  const capture = async (_vars: unknown, runner: string) => {
    polled.push(runner);
    return bound;
  };
  const none = { runnerSessionId: null, runnerSessionPath: null };
  for (const runner of ['claude', 'codex', 'grok'])
    assert.deepEqual(
      await captureRunnerSessionBeforePrompt(makeVars(), runner, [], {}, capture),
      none,
    );
  assert.deepEqual(polled, []);
  assert.deepEqual(
    await captureRunnerSessionBeforePrompt(makeVars(), 'pi', [], {}, capture),
    bound,
  );
  assert.deepEqual(polled, ['pi']);
});

test('post-prompt capture recovers an initially late exact runner session binding', async () => {
  const captureOptions = {
    sinceMs: 100,
    observedNotBeforeMs: 120,
    paneId: '%20',
    slotId: 'mini-ff-1',
  };
  let calls = 0;
  const result = await recaptureRunnerSessionMetadataIfMissing(
    makeVars({ slotId: 'mini-ff-1' }),
    'codex',
    ['/sessions/pre-existing.jsonl'],
    { runnerSessionId: null, runnerSessionPath: null },
    captureOptions,
    async (_vars, runner, beforePaths, options) => {
      calls += 1;
      assert.equal(runner, 'codex');
      assert.deepEqual(beforePaths, ['/sessions/pre-existing.jsonl']);
      assert.deepEqual(options, captureOptions);
      return {
        runnerSessionId: '01a0203f-4495-7f42-a499-abbe0d93f9e2',
        runnerSessionPath: '/sessions/late.jsonl',
      };
    },
  );

  assert.equal(calls, 1);
  assert.deepEqual(result, {
    runnerSessionId: '01a0203f-4495-7f42-a499-abbe0d93f9e2',
    runnerSessionPath: '/sessions/late.jsonl',
  });
});

test('post-prompt capture never borrows half a binding from the pre-prompt attempt', async () => {
  const result = await recaptureRunnerSessionMetadataIfMissing(
    makeVars(),
    'codex',
    [],
    { runnerSessionId: 'pre-prompt-id', runnerSessionPath: null },
    {},
    async () => ({ runnerSessionId: null, runnerSessionPath: '/sessions/post-prompt.jsonl' }),
  );

  assert.deepEqual(result, { runnerSessionId: null, runnerSessionPath: null });
});
