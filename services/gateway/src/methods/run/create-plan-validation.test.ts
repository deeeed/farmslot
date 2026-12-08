import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { RunCreateParams } from '@farmslot/protocol';

import type { loadProjectConfig } from '../../fleet/state.js';

import { resolveRunnerModelAndFollowUp } from './create-plan-validation.js';
import { assertWorkerReplayCompatibility } from './runner-compat-validation.js';

type ProjectConfig = Awaited<ReturnType<typeof loadProjectConfig>>;
const EMPTY_PROJECT: ProjectConfig = null;

function params(overrides: Partial<RunCreateParams> = {}): RunCreateParams {
  return {
    project: 'example-farm',
    flowType: 'fix-bug',
    ticketOrPr: 'PROJ-123',
    ...overrides,
  };
}

test('rejects incompatible runner/model/effort combinations at run.create before prepare', async () => {
  await assert.rejects(
    () =>
      resolveRunnerModelAndFollowUp(
        params({ runner: 'antigravity', model: 'gemini-4-neon-high', effort: 'high' }),
        EMPTY_PROJECT,
      ),
    /runner 'antigravity'.*does not support effort 'high'/,
  );

  await assert.rejects(
    () =>
      resolveRunnerModelAndFollowUp(
        params({ runner: 'codex', model: 'gpt-5.4', effort: 'ultra' }),
        EMPTY_PROJECT,
      ),
    /runner 'codex' with model 'gpt-5.4' does not support effort 'ultra'/,
  );

  await assert.rejects(
    () =>
      resolveRunnerModelAndFollowUp(
        params({
          runner: 'claude',
          model: 'opus',
          reviewSequence: [
            { runner: 'antigravity', model: 'gemini-4-neon-high', effort: 'high', mode: 'cold' },
          ],
        }),
        EMPTY_PROJECT,
      ),
    /review runner 'antigravity'.*does not support effort 'high'/,
  );
});

test('accepts compatible runner/model/effort combinations and auto/omitted effort', async () => {
  const agyAuto = await resolveRunnerModelAndFollowUp(
    params({ runner: 'antigravity', model: 'gemini-4-neon-high', effort: 'auto' }),
    EMPTY_PROJECT,
  );
  assert.equal(agyAuto.runner, 'antigravity');

  const agyDefault = await resolveRunnerModelAndFollowUp(
    params({ runner: 'antigravity', model: 'gemini-4-neon-high' }),
    EMPTY_PROJECT,
  );
  assert.equal(agyDefault.runner, 'antigravity');

  const claudeHigh = await resolveRunnerModelAndFollowUp(
    params({ runner: 'claude', model: 'opus', effort: 'high' }),
    EMPTY_PROJECT,
  );
  assert.equal(claudeHigh.effort, 'high');

  const codexUpper = await resolveRunnerModelAndFollowUp(
    params({ runner: 'codex', model: 'gpt-6-sol', effort: 'HIGH' }),
    EMPTY_PROJECT,
  );
  assert.equal(codexUpper.effort, 'HIGH');
});

test('replay runner override clears incompatible inherited effort while still rejecting incompatible models', () => {
  assert.deepEqual(
    assertWorkerReplayCompatibility(true, 'antigravity', 'gemini-4-neon-high', 'high'),
    { clearIncompatibleEffort: true },
  );
  assert.deepEqual(assertWorkerReplayCompatibility(true, 'claude', 'opus', 'high'), {
    clearIncompatibleEffort: false,
  });
  assert.deepEqual(
    assertWorkerReplayCompatibility(false, 'antigravity', 'gemini-4-neon-high', 'high'),
    { clearIncompatibleEffort: false },
  );
  assert.throws(
    () => assertWorkerReplayCompatibility(true, 'claude', 'gpt-5.4', 'high'),
    /runner 'claude' does not support model 'gpt-5\.4'/,
  );
});
