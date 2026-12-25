import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test, type TestContext } from 'node:test';

import { runnerPromptDigest } from './observability-prompt-digest.js';
import { makeVars } from './test-fixtures.js';

const PANE = '%129';
const tmux = await import('../core/tmux.js');
mock.module('../core/tmux.js', {
  namedExports: { ...tmux, resolveTmuxPaneId: async () => PANE },
});
const { runnerHasDurablePromptHandoff } = await import('./registry.js');

const PROMPT = 'Read TASK.md and follow its instructions.';
const record = (event: string, observedAt: number, session_id: string, extra = {}) => ({
  event,
  observedAt,
  session_id,
  tmuxPane: PANE,
  ...extra,
});
const submitted = (observedAt: number, session_id: string) =>
  record('UserPromptSubmit', observedAt, session_id, {
    runnerPromptDigest: runnerPromptDigest(PROMPT),
  });

function acceptance(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'prompt-ack-clock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const obs = join(dir, '.agent', '.observability');
  mkdirSync(obs, { recursive: true });
  const vars = makeVars({ repo: dir, remoteRepo: dir, projectName: 'synthetic-missing-project' });
  return async (gatewayMs: number, promptAcceptanceBaselineMs: number | null, rows: object[]) => {
    writeFileSync(join(obs, 'hooks.jsonl'), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
    const handoff = await runnerHasDurablePromptHandoff(
      vars,
      'slot:dev',
      'claude',
      PROMPT,
      gatewayMs,
      { requirePromptDigest: true, promptAcceptanceBaselineMs },
    );
    return handoff.accepted;
  };
}

// A retry reuses the pane and the prompt, so only the node clock tells the sessions apart.
test("a retry never takes the previous session's prompt as its own on a node 15s ahead", async (t) => {
  const accepted = acceptance(t);
  const gatewayNow = Date.now();
  const nodeNow = gatewayNow + 15_000;
  const previous = [
    submitted(nodeNow - 10_000, 'previous'),
    record('SessionStart', nodeNow - 1_000, 'new'),
  ];
  const failed = record('StopFailure', nodeNow - 9_000, 'previous', { failure: 'earlier failure' });
  assert.equal(await accepted(gatewayNow, nodeNow, previous), false);
  assert.equal(await accepted(gatewayNow, nodeNow, [...previous, failed]), false);
  assert.equal(
    await accepted(gatewayNow, nodeNow, [...previous, submitted(nodeNow + 1_000, 'new')]),
    true,
  );
});

test('an unreadable node clock falls back to the gateway time, so a submission still counts', async (t) => {
  const accepted = acceptance(t);
  const now = Date.now();
  const previous = submitted(now - 10_000, 'previous');
  assert.equal(await accepted(now, null, [previous]), false);
  assert.equal(await accepted(now, null, [previous, submitted(now + 1_000, 'new')]), true);
});
