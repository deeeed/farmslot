import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';

import { runnerPromptDigest } from './observability-prompt-digest.js';
import { makeVars } from './test-fixtures.js';

const PANE = '%129';
const tmux = await import('../core/tmux.js');
mock.module('../core/tmux.js', {
  namedExports: { ...tmux, resolveTmuxPaneId: async () => PANE },
});
const { runnerHasDurablePromptHandoff } = await import('./registry.js');

// A retry reuses the pane and the prompt, so only the node clock tells the sessions apart.
for (const nodeClock of ['known', 'unavailable'] as const)
  test(`a retry never takes the previous session's prompt as its own (node clock ${nodeClock}, 15s ahead)`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'prompt-ack-clock-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const obs = join(dir, '.agent', '.observability');
    mkdirSync(obs, { recursive: true });
    const vars = makeVars({ repo: dir, remoteRepo: dir, projectName: 'synthetic-missing-project' });
    const prompt = 'Read TASK.md and follow its instructions.';
    const gatewayNow = Date.now();
    const nodeNow = gatewayNow + 15_000;
    const record = (event: string, observedAt: number, session_id: string, extra = {}) => ({
      event,
      observedAt,
      session_id,
      tmuxPane: PANE,
      ...extra,
    });
    const digest = { runnerPromptDigest: runnerPromptDigest(prompt) };
    const previous = [
      record('UserPromptSubmit', nodeNow - 10_000, 'previous', digest),
      record('StopFailure', nodeNow - 9_000, 'previous', { failure: 'previous session failed' }),
      record('SessionStart', nodeNow - 1_000, 'new'),
    ];
    const accepted = async (records: object[]) => {
      writeFileSync(
        join(obs, 'hooks.jsonl'),
        records.map((entry) => `${JSON.stringify(entry)}\n`).join(''),
      );
      const handoff = await runnerHasDurablePromptHandoff(
        vars,
        'slot:dev',
        'claude',
        prompt,
        gatewayNow,
        {
          requirePromptDigest: true,
          promptAcceptanceBaselineMs: nodeClock === 'known' ? nodeNow : null,
        },
      );
      return handoff.accepted;
    };
    assert.equal(await accepted(previous.filter((entry) => entry.event !== 'StopFailure')), false);
    assert.equal(await accepted(previous), false);
    // The new session's own submission counts only while the node clock can place it.
    assert.equal(
      await accepted([...previous, record('UserPromptSubmit', nodeNow + 1_000, 'new', digest)]),
      nodeClock === 'known',
    );
  });
