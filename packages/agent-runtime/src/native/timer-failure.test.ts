import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createAcpSelfTurn } from './acp-self-turn.js';
import { createAcpSubagentTracker } from './acp-subagents.js';
import { createClaudeInputs } from './claude-input.js';

const refuse = () => {
  throw new Error('journal failed');
};

test("a runner's timers do not stop the host when its session refuses their event", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let refused = 0;
  const event = () => {
    refused++;
    refuse();
  };
  const turn = createAcpSelfTurn({
    free: () => true,
    waiting: () => false,
    begin: () => {},
    end: event,
  });
  turn.asked(true);
  assert.doesNotThrow(() => t.mock.timers.tick(120_000));
  assert.equal(refused, 1);

  const inputs = createClaudeInputs(
    () => {},
    () => ({ closed: false, compacting: false, turnRunning: true }),
    event,
  );
  await inputs.steer('more', 'c1');
  inputs.finishTurn(undefined);
  assert.doesNotThrow(() => t.mock.timers.tick(10_000));
  assert.equal(refused, 2);
});

test('a subagent poll does not stop the host when its session refuses the result', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'farmslot-timer-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const transcriptPath = join(root, 'child-1.jsonl');
  writeFileSync(
    transcriptPath,
    `${JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE' })}\n`,
  );
  let refused = false;
  const tracker = createAcpSubagentTracker({
    getParentModel: () => undefined,
    pollIntervalMs: 5,
    allowedTranscriptRoots: [root],
    publish: (event) => {
      if (event.type !== 'subagent.completed') return;
      refused = true;
      refuse();
    },
  });
  const output = { conversationId: 'child-1', transcriptPath };
  tracker.emitToolCompleted('t1', { name: 'invoke_subagent', output }, {});
  const deadline = performance.now() + 4_000;
  while (!refused && performance.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(refused, 'the timer polled the transcript');
  // An unhandled rejection would fail this test here.
  await new Promise((resolve) => setImmediate(resolve));
  await tracker.close();
});
