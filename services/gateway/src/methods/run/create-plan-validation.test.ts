import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { RunCreateParams } from '@farmslot/protocol';

import type { loadProjectConfig } from '../../fleet/state.js';

import { resolveRunnerModelAndFollowUp } from './create-plan-validation.js';
import {
  assertWorkerReplayCompatibility,
  validateReviewSelection,
} from './runner-compat-validation.js';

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

test('validateReviewSelection and run.create reject invalid project review selections synchronously', async () => {
  assert.throws(
    () =>
      validateReviewSelection({
        runner: 'antigravity',
        model: 'gemini-4-neon-high',
        effort: 'high',
        mode: 'cold',
      }),
    /Unsupported review effort for antigravity: high/,
  );
  assert.throws(
    () =>
      validateReviewSelection({
        runner: 'cursor',
        model: null,
        effort: 'high',
        mode: 'cold',
      }),
    /Unsupported review effort for cursor: high/,
  );
  assert.doesNotThrow(() =>
    validateReviewSelection({
      runner: 'antigravity',
      model: 'gemini-4-neon-high',
      effort: null,
      mode: 'cold',
    }),
  );

  const projectWithInvalidReview: NonNullable<ProjectConfig> = {
    name: 'example-farm',
    repoUrl: 'https://github.com/example/example.git',
    defaultBranch: 'main',
    paths: { runtimeDir: '.agent', artifactDir: 'temp/tasks' },
    defaults: {},
    hooks: {},
    health: {},
    ci: {
      repo: 'example/example',
      watchChecks: [],
      checkGroups: [],
      botPatterns: [],
    },
    jira: { project: 'PROJ' },
    review: {
      runner: 'antigravity',
      model: 'gemini-4-neon-high',
      effort: 'high',
    },
  };

  await assert.rejects(
    () =>
      resolveRunnerModelAndFollowUp(
        params({ runner: 'claude', model: 'opus' }),
        projectWithInvalidReview,
      ),
    /Unsupported review effort for antigravity: high/,
  );

  // Disabled pipeline review skips project review selection validation.
  const skipped = await resolveRunnerModelAndFollowUp(
    params({ runner: 'claude', model: 'opus', pipelineReview: 'none' }),
    projectWithInvalidReview,
  );
  assert.equal(skipped.runner, 'claude');

  // Ordinary QA, pr-complete, and lightweight interactive dev do not run the PR review loop.
  const qaAllowed = await resolveRunnerModelAndFollowUp(
    params({ flowType: 'qa', runner: 'claude', model: 'opus' }),
    projectWithInvalidReview,
  );
  assert.equal(qaAllowed.flowType, 'qa');

  const prCompleteAllowed = await resolveRunnerModelAndFollowUp(
    params({ flowType: 'pr-complete', runner: 'claude', model: 'opus' }),
    projectWithInvalidReview,
  );
  assert.equal(prCompleteAllowed.flowType, 'pr-complete');

  const lightweightDevAllowed = await resolveRunnerModelAndFollowUp(
    params({ flowType: 'dev', mode: 'interactive', runner: 'claude', model: 'opus' }),
    projectWithInvalidReview,
  );
  assert.equal(lightweightDevAllowed.flowType, 'dev');

  // update-branch can invoke review, so invalid project review config is rejected synchronously.
  await assert.rejects(
    () =>
      resolveRunnerModelAndFollowUp(
        params({ flowType: 'update-branch', runner: 'claude', model: 'opus' }),
        projectWithInvalidReview,
      ),
    /Unsupported review effort for antigravity: high/,
  );

  // Invalid defaults['review-pr'] (even without project.review) is caught synchronously for reviewed flows.
  const projectWithInvalidReviewDefault: NonNullable<ProjectConfig> = {
    ...projectWithInvalidReview,
    review: undefined,
    defaults: {
      'review-pr': { runner: 'antigravity', model: 'gemini-4-neon-high', effort: 'high' },
    },
  };
  await assert.rejects(
    () =>
      resolveRunnerModelAndFollowUp(
        params({ runner: 'claude', model: 'opus' }),
        projectWithInvalidReviewDefault,
      ),
    /Unsupported review effort for antigravity: high/,
  );

  // Loaded loadProjectConfig shape: review: { enabled: true } populates undefined keys that must
  // not overwrite invalid defaults['review-pr'].
  const projectWithLoadedEmptyReview: NonNullable<ProjectConfig> = {
    ...projectWithInvalidReviewDefault,
    review: {
      runner: undefined,
      model: undefined,
      effort: undefined,
      mode: undefined,
    },
  };
  await assert.rejects(
    () =>
      resolveRunnerModelAndFollowUp(
        params({ runner: 'claude', model: 'opus' }),
        projectWithLoadedEmptyReview,
      ),
    /Unsupported review effort for antigravity: high/,
  );

  // review-pr with an explicit valid worker is not rejected for an unused invalid project.review
  // or defaults['review-pr'].
  const explicitReviewPr = await resolveRunnerModelAndFollowUp(
    params({ flowType: 'review-pr', ticketOrPr: 'owner/repo#42', runner: 'claude', model: 'opus' }),
    projectWithInvalidReview,
  );
  assert.equal(explicitReviewPr.runner, 'claude');
  const explicitReviewPrWithBadDefault = await resolveRunnerModelAndFollowUp(
    params({ flowType: 'review-pr', ticketOrPr: 'owner/repo#42', runner: 'claude', model: 'opus' }),
    projectWithInvalidReviewDefault,
  );
  assert.equal(explicitReviewPrWithBadDefault.runner, 'claude');

  // review-pr with a pinned slot (whose slot.runner overrides defaults['review-pr']) and omitted
  // runner is allowed at create and deferred to slot/candidate resolution, whereas an explicit
  // invalid review-pr worker is rejected synchronously.
  const pinnedSlotReviewPr = await resolveRunnerModelAndFollowUp(
    params({ flowType: 'review-pr', ticketOrPr: 'owner/repo#42', slotId: 'macpro-1' }),
    projectWithInvalidReviewDefault,
  );
  assert.equal(pinnedSlotReviewPr.slotId, 'macpro-1');
  await assert.rejects(
    () =>
      resolveRunnerModelAndFollowUp(
        params({
          flowType: 'review-pr',
          ticketOrPr: 'owner/repo#42',
          runner: 'antigravity',
          model: 'gemini-4-neon-high',
          effort: 'high',
        }),
        projectWithInvalidReviewDefault,
      ),
    /runner 'antigravity'.*does not support effort 'high'/,
  );
});
