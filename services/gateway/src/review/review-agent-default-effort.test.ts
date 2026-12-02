import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import { executionModelFromSelection } from '@farmslot/review-dispatch';

import { makeRun } from '../run-engine/test-fixtures.js';
import { makeVars } from '../runners/test-fixtures.js';
import * as store from '../runs/store.js';

import { resolveNativeReviewLaunchEffort } from './review-agent.js';

const selection = { runner: 'codex', model: null, effort: null, mode: 'warm' as const };
const execution = executionModelFromSelection(selection);
const run = {
  ...makeRun({
    project: 'default-effort',
    flowType: 'review-pr',
    ticketOrPr: 'owner/repo#42',
    slotId: 'review-slot',
  }),
  transport: 'native' as const,
  nativeOwnerPrincipalId: 'native-owner',
};
// The retained reviewer's own native context, which launch and the gate check alike.
run.agentContexts = [
  {
    id: 'review-context',
    role: 'review',
    label: 'Review',
    status: 'complete',
    runId: run.id,
    slotId: 'review-slot',
    reviewId: 'review-default',
    runner: execution.runner,
    model: execution.model,
    runnerSessionId: 'retained-session',
    nativeSession: {
      sessionId: 'session',
      generation: 'generation',
      leaseId: 'lease',
      commandId: 'command',
      executionNodeId: 'local',
      ownerPrincipalId: 'native-owner',
      acceptedAt: '2026-10-16T00:00:00Z',
    },
  },
];
let deliveredEffort: string | null | undefined;
mock.module('../runs/store.js', { namedExports: { ...store, getRun: () => run } });
mock.module('./native-review-agent.js', {
  namedExports: {
    runNativeReviewAgent: async (input: { effort?: string | null }) => {
      deliveredEffort = input.effort;
      return { verdict: 'pass', issues: [] };
    },
  },
});
const { runReviewAgent } = await import('./review-agent.js');
const { assertWarmReviewRequestAvailable } = await import('../run-engine/review-plan.js');
const { registerWarmReviewerSession, resetWarmReviewerSessionsForTest, warmLineageScope } =
  await import('./session-mode.js');

test('recovery keeps the recorded Claude effort and a fresh launch fills medium', () => {
  assert.equal(
    resolveNativeReviewLaunchEffort({
      requestedEffort: null,
      runner: 'claude',
      model: 'opus',
      retained: null,
      recovering: true,
      contextEffort: 'high',
    }),
    'high',
  );
  assert.equal(
    resolveNativeReviewLaunchEffort({
      requestedEffort: null,
      runner: 'claude',
      model: 'opus',
      retained: null,
      recovering: true,
      contextEffort: null,
    }),
    null,
  );
  assert.equal(
    resolveNativeReviewLaunchEffort({
      requestedEffort: null,
      runner: 'claude',
      model: 'opus',
      retained: { effort: 'high' },
      recovering: false,
    }),
    'high',
  );
  assert.equal(
    resolveNativeReviewLaunchEffort({
      requestedEffort: null,
      runner: 'claude',
      model: 'opus',
      retained: null,
      recovering: false,
    }),
    'medium',
  );
});

test('WARM runner-default effort agrees at gate preflight and reviewer delivery', async () => {
  resetWarmReviewerSessionsForTest();
  registerWarmReviewerSession({
    ...execution,
    runId: run.id,
    reviewId: 'review-default',
    familyId: warmLineageScope(run),
    project: run.project,
    ownerPrincipalId: run.nativeOwnerPrincipalId,
    transport: 'native',
    taskDir: '/tmp/review',
    artifactScope: 'review-default',
    repository: 'owner/repo',
    prNumber: 42,
    contextId: 'review-context',
    windowName: 'review-context',
    slotId: 'review-slot',
    runnerSessionId: 'retained-session',
    runnerSessionPath: null,
    lastLoopNumber: 1,
    lastReviewedHeadSha: 'prior-head',
  });
  assert.doesNotThrow(() =>
    assertWarmReviewRequestAvailable(
      run,
      {
        ...selection,
        context: {
          reviewLineages: [{ repository: 'owner/repo', prNumber: 42, reviewId: 'review-default' }],
        },
      },
      [run],
    ),
  );
  await runReviewAgent(
    makeVars(),
    execution.runner,
    execution.model,
    '/tmp/review',
    'review-slot',
    run.id,
    100,
    1,
    'static-code',
    'review-default',
    'warm',
    null,
    'review-default',
  );
  assert.equal(deliveredEffort, execution.effort);
  resetWarmReviewerSessionsForTest();
});

test('a pre-upgrade claude review keeps an unset effort through warm preflight and delivery', async () => {
  resetWarmReviewerSessionsForTest();
  registerWarmReviewerSession({
    runId: run.id,
    reviewId: 'review-legacy',
    familyId: warmLineageScope(run),
    project: run.project,
    ownerPrincipalId: run.nativeOwnerPrincipalId,
    transport: 'native',
    taskDir: '/tmp/review',
    artifactScope: 'review-legacy',
    runner: 'claude',
    model: 'opus',
    effort: null,
    repository: 'owner/repo',
    prNumber: 42,
    contextId: 'review-context',
    windowName: 'review-context',
    slotId: 'review-slot',
    runnerSessionId: 'retained-session',
    runnerSessionPath: null,
    lastLoopNumber: 1,
    lastReviewedHeadSha: 'prior-head',
  });
  assert.doesNotThrow(() =>
    assertWarmReviewRequestAvailable(
      run,
      {
        runner: 'claude',
        model: 'opus',
        effort: null,
        mode: 'warm',
        context: {
          reviewLineages: [{ repository: 'owner/repo', prNumber: 42, reviewId: 'review-legacy' }],
        },
      },
      [run],
    ),
  );
  await runReviewAgent(
    makeVars(),
    'claude',
    'opus',
    '/tmp/review',
    'review-slot',
    run.id,
    100,
    1,
    'static-code',
    'review-legacy',
    'warm',
    null,
    'review-legacy',
  );
  assert.equal(deliveredEffort, null);
  resetWarmReviewerSessionsForTest();
});

test('cold Pi review keeps omitted effort unset for node-scoped launch resolution and preserves explicit effort', async () => {
  deliveredEffort = undefined;
  await runReviewAgent(
    makeVars({ machine: 'macwork' }),
    'pi',
    'litellm/DeepSeek-V4-Flash',
    '/tmp/review',
    'review-slot',
    run.id,
    100,
    1,
    'static-code',
    'review-pi-default',
    'cold',
    null,
    'review-pi-default',
  );
  assert.equal(deliveredEffort, null);

  deliveredEffort = undefined;
  await runReviewAgent(
    makeVars({ machine: 'macwork' }),
    'pi',
    'litellm/DeepSeek-V4-Flash',
    '/tmp/review',
    'review-slot',
    run.id,
    100,
    1,
    'static-code',
    'review-pi-explicit',
    'cold',
    'high',
    'review-pi-explicit',
  );
  assert.equal(deliveredEffort, 'high');
});

test('WARM Pi review with omitted effort passes preflight and preserves the retained effort', async () => {
  resetWarmReviewerSessionsForTest();
  registerWarmReviewerSession({
    runId: run.id,
    reviewId: 'review-pi-warm',
    familyId: warmLineageScope(run),
    project: run.project,
    ownerPrincipalId: run.nativeOwnerPrincipalId,
    transport: 'native',
    taskDir: '/tmp/review',
    artifactScope: 'review-pi-warm',
    runner: 'pi',
    model: 'litellm/DeepSeek-V4-Flash',
    effort: 'off',
    repository: 'owner/repo',
    prNumber: 42,
    contextId: 'review-context',
    windowName: 'review-context',
    slotId: 'review-slot',
    runnerSessionId: 'retained-session',
    runnerSessionPath: null,
    lastLoopNumber: 1,
    lastReviewedHeadSha: 'prior-head',
  });
  assert.doesNotThrow(() =>
    assertWarmReviewRequestAvailable(
      run,
      {
        runner: 'pi',
        model: 'litellm/DeepSeek-V4-Flash',
        effort: null,
        mode: 'warm',
        context: {
          reviewLineages: [{ repository: 'owner/repo', prNumber: 42, reviewId: 'review-pi-warm' }],
        },
      },
      [run],
    ),
  );
  deliveredEffort = undefined;
  await runReviewAgent(
    makeVars({ machine: 'macwork' }),
    'pi',
    'litellm/DeepSeek-V4-Flash',
    '/tmp/review',
    'review-slot',
    run.id,
    100,
    1,
    'static-code',
    'review-pi-warm',
    'warm',
    null,
    'review-pi-warm',
  );
  assert.equal(deliveredEffort, null);
  resetWarmReviewerSessionsForTest();
});
