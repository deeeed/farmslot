import assert from 'node:assert/strict';
import test from 'node:test';

import type { BacklogRefineResult } from '@farmslot/protocol';

import {
  describeRefinementSession,
  describeRefineOutput,
  refineRpcParams,
} from './refinement-cli.js';

test('refine CLI params cover prompt-only, launch and transport override', () => {
  assert.deepEqual(refineRpcParams({}), {});
  assert.deepEqual(
    refineRpcParams({
      runner: 'codex',
      model: 'gpt-5.6-sol',
      launch: true,
      runnerCommand: 'codex {{prompt_path}}',
      safetyTier: 'sandboxed',
      transport: 'tmux',
    }),
    {
      runner: 'codex',
      model: 'gpt-5.6-sol',
      runnerCommand: 'codex {{prompt_path}}',
      safetyTier: 'sandboxed',
      transport: 'tmux',
      launch: true,
    },
  );
  assert.throws(() => refineRpcParams({ transport: 'screen' }), /native or tmux/);
});

const base: Omit<BacklogRefineResult, 'item' | 'launched' | 'transport'> = {
  promptPath: '.backlog/refinement-prompts/x.md',
  tmuxSession: 'backlog-manual-000087',
  tmuxTarget: 'backlog-manual-000087',
  attachCommand: "tmux attach -t '=backlog-manual-000087'",
};
const nativeSession = {
  sessionId: 'c0ffee00-0000-4000-8000-000000000001',
  executionNodeId: 'local',
};

test('refine CLI output names the Farmslot Chat session or the tmux attach command', () => {
  assert.deepEqual(describeRefineOutput({ ...base, transport: 'tmux', launched: false }), {
    verb: 'Prepared',
    promptLine: 'prompt: .backlog/refinement-prompts/x.md',
    attachLine: "attach: tmux attach -t '=backlog-manual-000087'",
  });
  assert.equal(
    describeRefineOutput({ ...base, transport: 'tmux', launched: true }).verb,
    'Launched',
  );
  assert.equal(
    describeRefineOutput({ ...base, transport: 'native', launched: false }).attachLine,
    'chat: rerun with --launch to start the Farmslot Chat session',
  );
  const reopened = describeRefineOutput({
    ...base,
    transport: 'native',
    nativeSession,
    launched: false,
    attachedExisting: true,
  });
  assert.equal(reopened.verb, 'Reopened');
  assert.equal(reopened.attachLine, `chat: farmslot chat read ${nativeSession.sessionId}`);
});

test('refinement-session status prefers the live transport', () => {
  assert.deepEqual(describeRefinementSession({ ...base, exists: false }), {
    running: false,
    label: 'backlog-manual-000087',
    attachLine: "attach: tmux attach -t '=backlog-manual-000087'",
  });
  assert.deepEqual(
    describeRefinementSession({ ...base, exists: true, transport: 'native', nativeSession }),
    {
      running: true,
      label: `Farmslot Chat ${nativeSession.sessionId}`,
      attachLine: `chat: farmslot chat read ${nativeSession.sessionId}`,
    },
  );
});
