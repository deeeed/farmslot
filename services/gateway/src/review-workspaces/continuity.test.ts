import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type RepeatReviewContext,
  type ReviewWorkspaceBinding,
  type Run,
  workspaceReviewRoundAdmissionId,
} from '@farmslot/protocol';

import { assertPrimaryReviewContext } from '../run-engine/review-plan.js';

import {
  bindWorkspaceReviewResult,
  configureWorkspaceContinuity,
  rereviewWorkspaceReviewer,
  resolveWorkspaceContinuationSource,
  retainedWorkspaceNativeSession,
  workspaceReviewDispatchEffort,
} from './continuity.js';
import { resolveWorkspaceDispatchRound } from './native-continuity.js';

const prior = {
  id: 'prior',
  project: 'farm',
  ticketOrPr: 'example/app#42',
  status: 'done',
  transport: 'tmux',
  createdByPrincipalId: 'owner',
  nativeOwnerPrincipalId: 'owner',
  reviewWorkspace: { machine: 'machine' },
  agentContexts: [
    {
      id: 'review',
      role: 'review',
      status: 'complete',
      runner: 'cursor',
      model: 'model',
      runnerSessionId: 'chat',
      reviewId: 'lineage',
    },
  ],
} as Run;
const current = {
  project: 'farm',
  ticketOrPr: 'example/app#42',
  reviewMode: 'warm',
  transport: 'tmux',
  createdByPrincipalId: 'owner',
  nativeOwnerPrincipalId: 'owner',
  reviewWorkspaceTarget: { machine: 'machine' },
  metrics: { runner: 'cursor', model: 'model' },
} as Run;
const context = () =>
  ({
    repository: 'example/app',
    prNumber: 42,
    priorReviewedHeadSha: 'a'.repeat(40),
    session: { reviewId: 'lineage' },
  }) as RepeatReviewContext;

test('an omitted Claude effort keeps the recorded workspace reviewer', () => {
  const claudePrior = {
    ...prior,
    agentContexts: [
      { ...prior.agentContexts![0], runner: 'claude', model: 'opus', effort: 'medium' },
    ],
  } as Run;
  const claudeCurrent = {
    ...current,
    metrics: { runner: 'claude', model: 'opus' },
  } as Run;
  const result = context();
  configureWorkspaceContinuity(claudeCurrent, claudePrior, result);
  assert.equal(result.session?.continuity, 'resumed');
  assert.equal(result.session?.effort, 'medium');
  const unsetPrior = {
    ...claudePrior,
    agentContexts: [{ ...claudePrior.agentContexts![0], effort: null }],
  } as Run;
  const unset = context();
  configureWorkspaceContinuity(claudeCurrent, unsetPrior, unset);
  assert.equal(unset.session?.effort, null);
  assert.throws(
    () => configureWorkspaceContinuity({ ...claudeCurrent, effort: 'low' }, claudePrior, context()),
    /WARM review unavailable/,
  );
});

test('an explicit Claude effort can retry a stopped successor that inherited it', () => {
  const workspace: ReviewWorkspaceBinding = {
    workspaceId: 'workspace',
    machine: 'machine',
    executionNodeId: 'machine',
    checkoutPath: '/fixture/review',
    taskPath: '/fixture/review/task',
    artifactPath: '/fixture/review/task/artifacts',
    executionStoppedAt: '2026-11-18T00:00:00Z',
  };
  const baseline: Run = {
    ...prior,
    reviewWorkspace: { ...workspace, transferredTo: { runId: 'successor', generation: 1 } },
    agentContexts: [
      { ...prior.agentContexts![0], runner: 'claude', model: 'sonnet', effort: 'high' },
    ],
  };
  const retry: Run = {
    ...current,
    id: 'retry',
    metrics: { ...current.metrics, runner: 'claude', model: 'sonnet' },
    effort: 'high',
  };
  const successor: Run = {
    ...retry,
    id: 'successor',
    status: 'cancelled',
    effort: undefined,
    reviewWorkspace: {
      ...workspace,
      continuedFrom: {
        runId: baseline.id,
        headSha: 'a'.repeat(40),
        baseSha: 'b'.repeat(40),
        taskPath: workspace.taskPath,
      },
    },
    repeatReviewContext: {
      ...context(),
      mode: 'warm',
      session: {
        mode: 'warm',
        continuity: 'resumed',
        reviewId: 'lineage',
        priorSessionId: 'chat',
        effort: 'high',
      },
    },
  };
  const read = (id: string) => (id === successor.id ? successor : undefined);
  assert.equal(resolveWorkspaceContinuationSource(retry, baseline, read, 'lineage'), successor);
  successor.effort = 'medium';
  assert.throws(
    () => resolveWorkspaceContinuationSource(retry, baseline, read, 'lineage'),
    /retained workspace is held by its successor/,
  );
});

test('workspace dispatch defaults only a fresh Claude review', () => {
  const fresh: Run = {
    ...current,
    reviewMode: 'cold',
    metrics: { ...current.metrics, runner: 'claude', model: 'sonnet' },
  };
  assert.equal(workspaceReviewDispatchEffort(fresh), 'medium');
  assert.equal(workspaceReviewDispatchEffort({ ...fresh, effort: 'high' }), 'high');
  assert.equal(
    workspaceReviewDispatchEffort({ ...fresh, agentContexts: prior.agentContexts }),
    undefined,
  );
  assert.equal(workspaceReviewDispatchEffort({ ...fresh, reviewMode: 'warm' }), undefined);
  const fallback: RepeatReviewContext = {
    ...context(),
    mode: 'cold',
    session: {
      mode: 'cold',
      continuity: 'fresh',
      effort: null,
      fallback: { reason: 'retention-expired', detail: 'expired', comparedRanges: [] },
    },
  };
  assert.equal(
    workspaceReviewDispatchEffort({ ...fresh, repeatReviewContext: fallback }),
    undefined,
  );
  assert.equal(workspaceReviewDispatchEffort({ ...current, reviewMode: 'cold' }), undefined);
});

test('verified WARM workspace continuity retains exact PR lineage, session and last head', () => {
  const result = context();
  configureWorkspaceContinuity(current, prior, result);
  assert.equal(result.mode, 'warm');
  assert.deepEqual(result.session, {
    mode: 'warm',
    continuity: 'resumed',
    reviewId: 'lineage',
    repository: 'example/app',
    prNumber: 42,
    lastReviewedHeadSha: 'a'.repeat(40),
    priorRunId: 'prior',
    priorSessionId: 'chat',
    sessionId: 'chat',
    effort: null,
  });
});

test('unavailable WARM refuses instead of changing mode', () => {
  for (const other of [
    { ...prior, nativeOwnerPrincipalId: 'other' },
    { ...prior, project: 'other' },
    { ...prior, status: 'monitoring' },
    {
      ...prior,
      status: 'blocked',
      reviewWorkspace: {
        ...prior.reviewWorkspace!,
        retainedAt: '2026-11-18T00:00:00Z',
        executionStoppedAt: '2026-11-18T00:00:01Z',
      },
    },
    { ...prior, ticketOrPr: 'example/foreign#42' },
    { ...prior, agentContexts: [] },
    { ...prior, agentContexts: [{ ...prior.agentContexts![0], reviewId: 'foreign' }] },
    { ...prior, agentContexts: [{ ...prior.agentContexts![0], model: 'other' }] },
  ]) {
    const result = context();
    assert.throws(
      () => configureWorkspaceContinuity(current, other as Run, result),
      /WARM review unavailable/,
    );
    assert.equal(result.mode, 'warm');
  }
  assert.throws(
    () =>
      configureWorkspaceContinuity(current, prior, {
        ...context(),
        priorReviewedHeadSha: undefined,
      }),
    /missing prior reviewed head/,
  );
});

test('COLD records fresh continuity without a retained lineage', () => {
  const result = context();
  configureWorkspaceContinuity({ ...current, reviewMode: 'cold' }, prior, result);
  assert.deepEqual(result.session, { mode: 'cold', continuity: 'fresh', priorRunId: 'prior' });
});

test('planner and workspace continuity both honor the explicit run mode over PR defaults', () => {
  for (const mode of ['warm', 'cold'] as const) {
    const run = {
      ...current,
      flowType: 'review-pr',
      reviewMode: mode,
      prWork: { review: { options: { mode: mode === 'warm' ? 'cold' : 'warm' } } },
    } as Run;
    const result = context();
    if (mode === 'warm')
      assert.throws(() => assertPrimaryReviewContext(run), /explicit reviewId lineage/);
    else assert.doesNotThrow(() => assertPrimaryReviewContext(run));
    configureWorkspaceContinuity(run, prior, result);
    assert.equal(result.mode, mode);
    assert.equal(result.session?.continuity, mode === 'warm' ? 'resumed' : 'fresh');
  }
});

test('nested WARM selection without a retained session cannot fall back to COLD', () => {
  const run = {
    ...current,
    reviewMode: undefined,
    prWork: { review: { options: { mode: 'warm' } } },
  } as Run;
  assert.throws(
    () => configureWorkspaceContinuity(run, { ...prior, agentContexts: [] }, context()),
    /WARM review unavailable/,
  );
});

test('workspace continuity binds the creator generation in both directions', () => {
  for (const [priorGeneration, currentGeneration] of [
    [undefined, 1],
    [1, undefined],
  ]) {
    assert.throws(
      () =>
        configureWorkspaceContinuity(
          { ...current, createdByPrincipalGeneration: currentGeneration },
          { ...prior, createdByPrincipalGeneration: priorGeneration },
          context(),
        ),
      /WARM review unavailable/,
    );
  }
  const result = context();
  configureWorkspaceContinuity(
    { ...current, createdByPrincipalGeneration: 1 },
    { ...prior, createdByPrincipalGeneration: 1 },
    result,
  );
  assert.equal(result.session?.continuity, 'resumed');
  assert.equal(result.session?.sessionId, 'chat');
});

test('the Codex workspace capability permits a verified retained conversation', () => {
  const source = {
    ...prior,
    agentContexts: prior.agentContexts!.map((c) => ({
      ...c,
      runner: 'codex',
      runnerSessionPath: '/owned/previous/rollout.jsonl',
    })),
  };
  const next = { ...current, metrics: { runner: 'codex', model: 'model' } };
  const result = context();
  configureWorkspaceContinuity(next, source, result);
  assert.equal(result.session?.priorSessionId, 'chat');
  assert.equal(result.session?.continuity, 'resumed');
});

test('only expiry permits an explicit COLD fallback and preserves the prior lineage', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-06T01:00:00Z') });
  const source = {
    ...prior,
    completedAt: '2026-11-01T00:00:00Z',
    reviewWorkspace: { ...prior.reviewWorkspace!, retentionDays: 2 },
  };
  const result = context();
  result.currentHeadSha = 'b'.repeat(40);
  const subject = {
    repository: 'example/app',
    repositoryUrl: 'https://example.invalid/app.git',
    baseSha: 'c'.repeat(40),
    headSha: result.currentHeadSha,
    branch: 'feature',
    title: 'Fixture',
    body: '',
    capturedAt: '2026-11-06T01:00:00Z',
  };
  configureWorkspaceContinuity(current, source, result, subject);
  assert.equal(result.mode, 'cold');
  assert.equal(result.session?.reviewId, 'lineage');
  assert.match(result.session?.fallback?.detail ?? '', /expired/);
  assert.deepEqual(result.session?.fallback?.comparedRanges, [
    `${subject.baseSha}...${subject.headSha}`,
  ]);
  const live = context();
  configureWorkspaceContinuity(
    current,
    { ...source, completedAt: '2026-11-05T00:00:00Z' },
    live,
    subject,
  );
  assert.equal(live.mode, 'warm');
});

test('an explicit cold launch does not copy an expired reviewer effort', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-06T01:00:00Z') });
  const source = {
    ...prior,
    completedAt: '2026-11-01T00:00:00Z',
    reviewWorkspace: { ...prior.reviewWorkspace!, retentionDays: 2 },
    agentContexts: [
      { ...prior.agentContexts![0], runner: 'codex', model: 'gpt-6.1-sol', effort: 'ultra' },
    ],
  } as Run;
  const cold = {
    ...current,
    reviewMode: 'cold' as const,
    metrics: { runner: 'claude', model: 'opus' },
    reviewContext: {
      reviewLineages: [{ reviewId: 'lineage', repository: 'example/app', prNumber: 42 }],
    },
  };
  const omitted = context();
  configureWorkspaceContinuity(cold, source, omitted);
  assert.equal(omitted.session?.continuity, 'fresh');
  assert.equal(omitted.session?.effort, null);
  const explicit = context();
  configureWorkspaceContinuity({ ...cold, effort: 'medium' }, source, explicit);
  assert.equal(explicit.session?.effort, 'medium');
});

test('a warm expiry keeps the recorded reviewer effort', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-06T01:00:00Z') });
  const source = {
    ...prior,
    completedAt: '2026-11-01T00:00:00Z',
    reviewWorkspace: { ...prior.reviewWorkspace!, retentionDays: 2 },
    agentContexts: [
      { ...prior.agentContexts![0], runner: 'claude', model: 'opus', effort: 'medium' },
    ],
  } as Run;
  const result = context();
  configureWorkspaceContinuity(
    { ...current, metrics: { runner: 'claude', model: 'opus' } },
    source,
    result,
  );
  assert.equal(result.mode, 'cold');
  assert.match(result.session?.fallback?.detail ?? '', /expired/);
  assert.equal(result.session?.effort, 'medium');
});

test('explicit cold after expiry may use another authorized machine while preserving the expiry reason', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-06T00:00:00Z') });
  const result = context();
  const source = {
    ...prior,
    reviewWorkspace: { ...prior.reviewWorkspace!, retainedUntil: '2026-11-03T00:00:00Z' },
  };
  configureWorkspaceContinuity(
    {
      ...current,
      reviewMode: 'cold',
      reviewContext: {
        reviewLineages: [{ reviewId: 'lineage', repository: 'example/app', prNumber: 42 }],
      },
      reviewWorkspaceTarget: { machine: 'other-machine' },
    },
    source,
    result,
  );
  assert.equal(result.mode, 'cold');
  assert.match(result.session?.fallback?.detail ?? '', /expired/);
});

test('every resumable terminal adapter preserves the exact retained conversation', () => {
  for (const runner of ['claude', 'codex', 'pi', 'cursor', 'grok']) {
    const source = { ...prior, agentContexts: prior.agentContexts!.map((c) => ({ ...c, runner })) };
    const result = context();
    configureWorkspaceContinuity(
      { ...current, metrics: { runner, model: 'model' } },
      source,
      result,
    );
    assert.equal(result.session?.sessionId, 'chat');
    assert.equal(result.session?.continuity, 'resumed');
  }
});

test('an unsupported adapter keeps the delta and prior findings in a fresh session', () => {
  const source = {
    ...prior,
    agentContexts: prior.agentContexts!.map((c) => ({
      ...c,
      runner: 'opencode',
      effort: 'medium',
    })),
  };
  const run = {
    ...current,
    effort: 'medium',
    metrics: { runner: 'opencode', model: 'model' },
  };
  const result = {
    ...context(),
    currentHeadSha: 'b'.repeat(40),
    unresolvedFindings: [{ file: 'src/file.ts', line: 1, description: 'Earlier finding' }],
  };
  configureWorkspaceContinuity(run, source, result);
  assert.equal(result.mode, 'cold');
  assert.equal(result.session?.continuity, 'fresh');
  assert.equal(result.session?.reviewId, 'lineage');
  assert.equal(result.session?.sessionId, undefined);
  assert.equal(result.session?.fallback?.reason, 'session-resume-unsupported');
  assert.equal(result.session?.effort, 'medium');
  assert.deepEqual(result.session?.fallback?.comparedRanges, [
    `${'a'.repeat(40)}..${'b'.repeat(40)}`,
  ]);
  assert.equal(result.unresolvedFindings[0].description, 'Earlier finding');
  assert.throws(
    () =>
      configureWorkspaceContinuity(run, { ...source, createdByPrincipalId: 'foreign' }, context()),
    /WARM review unavailable/,
  );
});

test('a stopped transferred attempt without a verdict keeps WARM and its validated delta baseline', () => {
  const source = {
    ...prior,
    reviewWorkspace: {
      ...prior.reviewWorkspace!,
      workspaceId: 'source',
      transferredTo: { runId: 'interrupted', generation: 1 },
    },
  };
  const interrupted: Run = {
    ...prior,
    id: 'interrupted',
    status: 'cancelled',
    metrics: { ...current.metrics },
    reviewResult: undefined,
    reviewWorkspace: {
      ...source.reviewWorkspace,
      transferredTo: undefined,
      executionStoppedAt: '2026-11-12T00:00:00Z',
      continuedFrom: {
        runId: prior.id,
        headSha: 'a'.repeat(40),
        baseSha: '0'.repeat(40),
        taskPath: '/prior/task',
      },
    },
    repeatReviewContext: {
      ...context(),
      session: { mode: 'warm', continuity: 'resumed', reviewId: 'lineage', priorSessionId: 'chat' },
    },
  };
  const result = { ...context(), currentHeadSha: 'b'.repeat(40) };
  configureWorkspaceContinuity({ ...current, id: 'next' }, source, result, undefined, [
    interrupted,
  ]);
  assert.equal(result.session?.fallback, undefined);
  assert.equal(result.priorReviewedHeadSha, 'a'.repeat(40));
  assert.equal(result.mode, 'warm');
  assert.equal(result.session?.priorRunId, interrupted.id);
  assert.equal(result.session?.sessionId, 'chat');
  for (const other of [
    { ...interrupted, status: 'monitoring' as const },
    { ...interrupted, nativeOwnerPrincipalId: 'foreign' },
    { ...interrupted, effort: 'high' },
  ]) {
    assert.throws(
      () =>
        configureWorkspaceContinuity(
          { ...current, id: 'next' },
          source,
          { ...context(), currentHeadSha: 'b'.repeat(40) },
          undefined,
          [other],
        ),
      /held by its successor/,
    );
  }
  const claudeCurrent = {
    ...current,
    id: 'next',
    metrics: { runner: 'claude', model: 'opus' },
  } as Run;
  const claudeSource = {
    ...source,
    agentContexts: [
      { ...source.agentContexts![0], runner: 'claude', model: 'opus', effort: 'high' },
    ],
  };
  const claudeInterrupted = {
    ...interrupted,
    metrics: { runner: 'claude', model: 'opus' },
    effort: 'high',
    agentContexts: claudeSource.agentContexts,
  } as Run;
  const claudeResult = { ...context(), currentHeadSha: 'b'.repeat(40) };
  configureWorkspaceContinuity(claudeCurrent, claudeSource, claudeResult, undefined, [
    claudeInterrupted,
  ]);
  assert.equal(claudeResult.session?.continuity, 'resumed');
  assert.throws(
    () =>
      configureWorkspaceContinuity(
        { ...claudeCurrent, effort: 'low' },
        claudeSource,
        { ...context(), currentHeadSha: 'b'.repeat(40) },
        undefined,
        [claudeInterrupted],
      ),
    /WARM review unavailable/,
  );
});

test('a historical ancestry diagnosis defers to pinned scope qualification', () => {
  const result = { ...context(), warmUnavailableReason: 'Rebased head' };
  configureWorkspaceContinuity(current, prior, result);
  assert.equal(result.mode, 'warm');
  assert.equal(result.session?.continuity, 'resumed');
});

test('workspace lineage normalizes current and prior GitHub pull URLs', () => {
  for (const currentTicket of ['example/app#42', 'https://github.com/example/app/pull/42'])
    for (const priorTicket of ['example/app#42', 'https://github.com/example/app/pull/42']) {
      const result = context();
      configureWorkspaceContinuity(
        { ...current, ticketOrPr: currentTicket },
        { ...prior, ticketOrPr: priorTicket },
        result,
      );
      assert.equal(result.session?.continuity, 'resumed');
      assert.equal(result.session?.sessionId, 'chat');
    }
});

test('a refused retained reviewer names each mismatch, requested against retained', () => {
  // 8a67986e: the reviewer ran pi with a thinking-level model suffix and effort high.
  const piPrior = {
    ...prior,
    agentContexts: [
      {
        ...prior.agentContexts![0],
        runner: 'pi',
        model: 'litellm/claude-opus-5-5:medium',
        effort: 'high',
      },
    ],
  } as Run;
  const piCurrent = {
    ...current,
    effort: 'medium',
    metrics: { runner: 'pi', model: 'litellm/claude-opus-5-5' },
  } as Run;
  assert.throws(() => configureWorkspaceContinuity(piCurrent, piPrior, context()), {
    message:
      'WARM review unavailable: missing or foreign reviewId lineage (mismatch: effort, model; requested pi litellm/claude-opus-5-5 effort medium, retained pi litellm/claude-opus-5-5:medium effort high)',
  });
  assert.throws(
    () =>
      configureWorkspaceContinuity(current, prior, {
        ...context(),
        session: { ...context().session!, reviewId: 'other-lineage' },
      }),
    /\(mismatch: reviewId; requested other-lineage, retained lineage\)/,
  );
});

const nativeBinding = {
  sessionId: '10000000-0000-4000-8000-000000000001',
  leaseId: '20000000-0000-4000-8000-000000000001',
  commandId: '30000000-0000-4000-8000-000000000001',
  generation: 'gen-1',
  executionNodeId: 'machine',
  ownerPrincipalId: 'owner',
  safetyTier: 'sandboxed' as const,
  effort: 'high',
  closedAt: '2026-11-18T00:00:02Z',
};

const nativeWorkspace: ReviewWorkspaceBinding = {
  workspaceId: 'workspace',
  machine: 'machine',
  executionNodeId: 'machine',
  checkoutPath: '/owned/runs/workspace/source',
  taskPath: '/owned/runs/workspace/task',
  artifactPath: '/owned/runs/workspace/task/artifacts',
  retainedAt: '2026-11-18T00:00:00Z',
  retainedUntil: '2099-01-01T00:00:00Z',
  executionStoppedAt: '2026-11-18T00:00:02Z',
};

const nativePrior = {
  ...prior,
  transport: 'native' as const,
  effort: 'high',
  reviewWorkspaceTarget: { machine: 'machine' },
  reviewWorkspace: nativeWorkspace,
  metrics: { runner: 'codex', model: 'gpt-6.2-sol' },
  agentContexts: [
    {
      ...prior.agentContexts![0],
      runner: 'codex',
      model: 'gpt-6.2-sol',
      effort: 'high',
      runnerSessionId: 'native-thread-1',
      nativeSession: nativeBinding,
    },
  ],
} as Run;

const nativeCurrent = {
  ...current,
  id: 'native-next',
  transport: 'native' as const,
  effort: 'high',
  metrics: { runner: 'codex', model: 'gpt-6.2-sol' },
} as Run;

test('native-transport WARM continuation admits matching retained native reviewers across runners', () => {
  for (const runner of ['codex', 'claude', 'pi', 'cursor', 'grok', 'opencode', 'claude-acp']) {
    const source = {
      ...nativePrior,
      metrics: { runner, model: 'model' },
      agentContexts: [
        {
          ...nativePrior.agentContexts![0],
          runner,
          model: 'model',
          effort: 'high',
          nativeSession: { ...nativeBinding, effort: 'high' },
        },
      ],
    } as Run;
    const next = {
      ...nativeCurrent,
      effort: 'high',
      metrics: { runner, model: 'model' },
    } as Run;
    const result = context();
    configureWorkspaceContinuity(next, source, result);
    assert.equal(result.mode, 'warm');
    assert.equal(result.session?.continuity, 'resumed');
    assert.equal(result.session?.priorSessionId, 'native-thread-1');
    assert.equal(result.session?.sessionId, 'native-thread-1');
    assert.equal(result.session?.priorRunId, source.id);
    assert.equal(result.session?.effort, 'high');
    assert.equal(
      retainedWorkspaceNativeSession(next, source, source)?.binding.sessionId,
      nativeBinding.sessionId,
    );
  }
});

test('cross-transport WARM continuation (native <-> tmux) is refused with mismatch: transport', () => {
  assert.throws(
    () =>
      configureWorkspaceContinuity({ ...nativeCurrent, transport: 'tmux' }, nativePrior, context()),
    /\(mismatch: transport;/,
  );
  assert.throws(
    () =>
      configureWorkspaceContinuity(
        { ...nativeCurrent, metrics: { runner: 'cursor', model: 'model' }, effort: undefined },
        prior,
        context(),
      ),
    /\(mismatch: transport;/,
  );
});

test('native-transport WARM continuation enforces owner, generation, stop, profile and session invariants', () => {
  const profileA = {
    executionNodeId: 'machine',
    runner: 'codex',
    profileId: 'profile-a',
    accountContextId: 'acct-a',
  };
  const profileB = {
    executionNodeId: 'machine',
    runner: 'codex',
    profileId: 'profile-b',
    accountContextId: 'acct-b',
  };
  for (const [label, runOverride, priorOverride, pattern] of [
    ['different owner', {}, { nativeOwnerPrincipalId: 'foreign' }, /mismatch: owner/],
    [
      'creator generation mismatch',
      { createdByPrincipalGeneration: 1 },
      { createdByPrincipalGeneration: undefined },
      /mismatch: owner/,
    ],
    [
      'executionStoppedAt missing',
      {},
      { reviewWorkspace: { ...nativeWorkspace, executionStoppedAt: undefined } },
      /mismatch: execution not stopped/,
    ],
    [
      'unclosed native session',
      {},
      {
        agentContexts: [
          {
            ...nativePrior.agentContexts![0],
            nativeSession: { ...nativeBinding, closedAt: undefined },
          },
        ],
      },
      /mismatch: execution not stopped/,
    ],
    [
      'released native session without transfer',
      {},
      {
        agentContexts: [
          {
            ...nativePrior.agentContexts![0],
            nativeSession: { ...nativeBinding, releasedAt: '2026-11-18T00:00:05Z' },
          },
        ],
      },
      /mismatch: native session released/,
    ],
    [
      'different machine',
      { reviewWorkspaceTarget: { machine: 'other-machine' } },
      {},
      /mismatch: machine/,
    ],
    ['different effort', { effort: 'medium' }, {}, /mismatch: effort/],
    [
      'different model',
      { metrics: { runner: 'codex', model: 'gpt-6.1-sol' } },
      {},
      /mismatch: model/,
    ],
    [
      'different nativeProfile',
      { nativeProfile: profileB },
      {
        nativeProfile: profileA,
        agentContexts: [
          {
            ...nativePrior.agentContexts![0],
            nativeSession: { ...nativeBinding, profile: profileA },
          },
        ],
      },
      /mismatch: nativeProfile/,
    ],
    [
      'missing nativeSession binding',
      {},
      {
        agentContexts: [{ ...nativePrior.agentContexts![0], nativeSession: undefined }],
      },
      /retained session is missing, foreign or incompatible/,
    ],
    [
      'pending native recovery',
      {},
      {
        agentContexts: [
          {
            ...nativePrior.agentContexts![0],
            nativeSession: {
              ...nativeBinding,
              recovery: {
                fromGeneration: 'gen-1',
                commandId: 'cmd',
                requestedAt: '2026-11-18T00:00:03Z',
              },
            },
          },
        ],
      },
      /retained session is missing, foreign or incompatible/,
    ],
  ] as const) {
    assert.throws(
      () =>
        configureWorkspaceContinuity(
          { ...nativeCurrent, ...runOverride } as Run,
          { ...nativePrior, ...priorOverride } as Run,
          context(),
        ),
      pattern,
      label,
    );
  }
});

test('native-transport stopped no-verdict transfer chain resolves the active successor lease', () => {
  const baseline: Run = {
    ...nativePrior,
    reviewWorkspace: {
      ...nativeWorkspace,
      transferredTo: { runId: 'interrupted', generation: 1 },
    },
    agentContexts: [
      {
        ...nativePrior.agentContexts![0],
        nativeSession: { ...nativeBinding, releasedAt: '2026-11-18T00:01:00Z' },
      },
    ],
  };
  const interruptedBinding = {
    ...nativeBinding,
    leaseId: '20000000-0000-4000-8000-000000000002',
    generation: 'gen-2',
    handoffFrom: { runId: baseline.id, contextId: 'review', leaseId: nativeBinding.leaseId },
    handoffCompletedAt: '2026-11-18T00:01:00Z',
    closedAt: '2026-11-18T00:02:00Z',
  };
  const interrupted: Run = {
    ...nativeCurrent,
    id: 'interrupted',
    status: 'cancelled',
    reviewResult: undefined,
    reviewWorkspace: {
      ...nativeWorkspace,
      taskPath: '/owned/runs/workspace/tasks/interrupted',
      artifactPath: '/owned/runs/workspace/tasks/interrupted/artifacts',
      continuedFrom: {
        runId: baseline.id,
        headSha: 'a'.repeat(40),
        baseSha: '0'.repeat(40),
        taskPath: nativeWorkspace.taskPath,
      },
      executionStoppedAt: '2026-11-18T00:02:00Z',
    },
    agentContexts: [
      {
        ...nativePrior.agentContexts![0],
        status: 'failed',
        nativeSession: interruptedBinding,
      },
    ],
    repeatReviewContext: {
      ...context(),
      mode: 'warm',
      session: {
        mode: 'warm',
        continuity: 'resumed',
        reviewId: 'lineage',
        priorSessionId: 'native-thread-1',
        effort: 'high',
      },
    },
  };
  const result = { ...context(), currentHeadSha: 'b'.repeat(40) };
  configureWorkspaceContinuity(nativeCurrent, baseline, result, undefined, [interrupted]);
  assert.equal(result.mode, 'warm');
  assert.equal(result.session?.priorRunId, interrupted.id);
  assert.equal(result.session?.sessionId, 'native-thread-1');
  const resolved = retainedWorkspaceNativeSession(nativeCurrent, interrupted, baseline);
  assert.equal(resolved?.run.id, interrupted.id);
  assert.equal(resolved?.binding.leaseId, interruptedBinding.leaseId);

  // Multi-hop: a later contextless successor (no nativeSession) still resolves the intermediate lease holder.
  const contextless: Run = {
    ...interrupted,
    id: 'contextless',
    reviewWorkspace: {
      ...interrupted.reviewWorkspace!,
      taskPath: '/owned/runs/workspace/tasks/contextless',
      artifactPath: '/owned/runs/workspace/tasks/contextless/artifacts',
      continuedFrom: {
        runId: interrupted.id,
        headSha: 'a'.repeat(40),
        baseSha: '0'.repeat(40),
        taskPath: interrupted.reviewWorkspace!.taskPath,
      },
    },
    agentContexts: [],
  };
  const interruptedWithTransfer: Run = {
    ...interrupted,
    reviewWorkspace: {
      ...interrupted.reviewWorkspace!,
      transferredTo: { runId: contextless.id, generation: 2 },
    },
  };
  const multiHopResult = { ...context(), currentHeadSha: 'b'.repeat(40) };
  configureWorkspaceContinuity(nativeCurrent, baseline, multiHopResult, undefined, [
    interruptedWithTransfer,
    contextless,
  ]);
  assert.equal(multiHopResult.mode, 'warm');
  assert.equal(multiHopResult.session?.priorRunId, contextless.id);
  const multiHopLease = retainedWorkspaceNativeSession(nativeCurrent, contextless, baseline, (id) =>
    [interruptedWithTransfer, contextless].find((candidate) => candidate.id === id),
  );
  assert.equal(multiHopLease?.run.id, interrupted.id);
  assert.equal(multiHopLease?.binding.leaseId, interruptedBinding.leaseId);
  assert.throws(
    () =>
      configureWorkspaceContinuity(
        nativeCurrent,
        baseline,
        { ...context(), currentHeadSha: 'b'.repeat(40) },
        undefined,
        [{ ...interrupted, transport: 'tmux' }],
      ),
    /held by its successor/,
  );
  assert.throws(
    () =>
      configureWorkspaceContinuity(
        nativeCurrent,
        baseline,
        { ...context(), currentHeadSha: 'b'.repeat(40) },
        undefined,
        [
          {
            ...interrupted,
            agentContexts: [
              {
                ...interrupted.agentContexts![0],
                nativeSession: { ...interruptedBinding, closedAt: undefined },
              },
            ],
          },
        ],
      ),
    /held by its successor/,
  );
});

test('rereviewWorkspaceReviewer and bindWorkspaceReviewResult support native WARM runs', () => {
  assert.equal(rereviewWorkspaceReviewer(nativePrior)?.reviewId, 'lineage');
  assert.equal(
    rereviewWorkspaceReviewer({ ...nativePrior, status: 'blocked' })?.reviewId,
    'lineage',
  );
  assert.equal(
    rereviewWorkspaceReviewer({
      ...nativePrior,
      agentContexts: [{ ...nativePrior.agentContexts![0], nativeSession: undefined }],
    }),
    undefined,
  );
  const bound = bindWorkspaceReviewResult(
    {
      ...nativeCurrent,
      reviewWorkspaceSubject: {
        repository: 'example/app',
        repositoryUrl: 'https://example.invalid/app.git',
        baseSha: 'a'.repeat(40),
        headSha: 'b'.repeat(40),
        branch: 'feature',
        title: 'Fixture',
        body: '',
        capturedAt: '2026-11-18T00:05:00Z',
      },
      repeatReviewContext: {
        ...context(),
        mode: 'warm',
        session: {
          mode: 'warm',
          continuity: 'resumed',
          reviewId: 'lineage',
          priorRunId: nativePrior.id,
          priorSessionId: 'native-thread-1',
          sessionId: 'native-thread-1',
        },
      },
      agentContexts: nativePrior.agentContexts,
    } as Run,
    {
      recommendation: 'APPROVE',
      reviewMd: 'Looks good.',
      lineComments: [],
    },
  );
  assert.equal(bound.session?.mode, 'warm');
  assert.equal(bound.session?.continuity, 'resumed');
  assert.equal(bound.session?.sessionId, 'native-thread-1');
  assert.equal(bound.session?.priorSessionId, 'native-thread-1');
});

test('resolveWorkspaceDispatchRound reuses pending and infrastructure-fallback rounds on unfinished native replay', () => {
  const baseRun = {
    ...nativeCurrent,
    createdAt: '2026-11-18T00:05:00Z',
    engineState: { workspaceReviewDispatchGeneration: 2 },
    agentContexts: [
      {
        ...nativePrior.agentContexts![0],
        nativeSession: { ...nativeBinding, acceptedAt: undefined, closedAt: undefined },
      },
    ],
  } as Run;
  const round2 = workspaceReviewRoundAdmissionId(baseRun, 2);

  // Pending round written by admitReviewRound must be reused on generation 3 replay.
  const pendingReuse = resolveWorkspaceDispatchRound(
    {
      ...baseRun,
      reviewRoundAdmissions: [round2],
      reviewRoundSettlements: {
        [round2]: {
          kind: 'pending',
          reason: 'Waiting for reviewer verdict',
          at: '2026-11-18T00:05:01Z',
        },
      },
    },
    3,
  );
  assert.deepEqual(pendingReuse, { roundGen: 2, roundId: round2 });

  // Infrastructure-fallback round before fresh COLD acceptance must also be reused so refund persists.
  const fallbackReuse = resolveWorkspaceDispatchRound(
    {
      ...baseRun,
      reviewRoundAdmissions: [round2],
      reviewRoundSettlements: {
        [round2]: {
          kind: 'infrastructure-fallback',
          reason: 'missing',
          at: '2026-11-18T00:05:02Z',
        },
      },
      agentContexts: [
        {
          ...baseRun.agentContexts![0],
          reviewFallback: {
            reason: 'session-unavailable',
            detail: 'missing',
            comparedRanges: ['aaaa..bbbb'],
          },
        },
      ],
    },
    3,
  );
  assert.deepEqual(fallbackReuse, { roundGen: 2, roundId: round2 });

  // A settled verdict or failed launch starts a fresh round for generation 3.
  const settledNew = resolveWorkspaceDispatchRound(
    {
      ...baseRun,
      reviewRoundAdmissions: [round2],
      reviewRoundSettlements: {
        [round2]: { reason: 'failed', at: '2026-11-18T00:05:02Z' },
      },
    },
    3,
  );
  assert.equal(settledNew.roundGen, 3);
  assert.equal(settledNew.roundId, workspaceReviewRoundAdmissionId(baseRun, 3));
});
