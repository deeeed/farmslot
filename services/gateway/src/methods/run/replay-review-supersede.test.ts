// A hung native reviewer (run 2ee4401c) must be replaceable without `run.cancel`: an operator
// `replayStep("review")` supersedes the replay whose engine started it, stops the live reviewer
// fail-closed, and launches a replacement. `run.pause` stays refused during `reviewing`: a resume
// would launch a second reviewer under the new generation beside the paused one.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { AgentContext, Principal, ReviewStatus, Run } from '@farmslot/protocol';

import '../../core/private-pool.test-support.js';

process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'runner-service';

const worker = await import('../../runners/native/worker.js');
const stops: Array<{ contextId: string; stopUnconfirmedAt?: string }> = [];
let hostConfirmsStop = true;
mock.module('../../runners/native/worker.js', {
  namedExports: {
    ...worker,
    // Host boundary: the native host either confirms the lease closed or cannot confirm it.
    cancelNativeWorkerContext: async (
      runId: string,
      context: AgentContext,
      options: { expectedStopIntent?: { stopUnconfirmedAt: string } } = {},
    ) => {
      stops.push({
        contextId: context.id,
        stopUnconfirmedAt: options.expectedStopIntent?.stopUnconfirmedAt,
      });
      if (!hostConfirmsStop) return { confirmed: false };
      const run = getRun(runId)!;
      updateRun(runId, {
        agentContexts: run.agentContexts!.map((ctx) =>
          ctx.id === context.id
            ? { ...ctx, nativeSession: { ...ctx.nativeSession!, closedAt: 'closed' } }
            : ctx,
        ),
      });
      return { confirmed: true, generation: context.nativeSession?.generation };
    },
  },
});

const { createRun, deleteRun, getRun, updateRun } = await import('../../runs/store.js');
const { runPause } = await import('./lifecycle-control.js');
const { runReplayStep } = await import('./replay-step.js');
const { lastReviewedBaseline } = await import('../../review/replay-continuation.js');
const { uncertainReviewerToAdopt } = await import('../../review/uncertain-reviewer.js');
const { runWithSessionOriginator } = await import('../../security/work-originator.js');

const service: Principal = {
  id: 'runner-service',
  subject: { type: 'service', displayName: 'Runner' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};

const DEV_CONTEXT: AgentContext = {
  id: 'dev-1',
  role: 'dev',
  label: 'Dev',
  status: 'complete',
  runId: '',
  slotId: null,
};

function liveReviewer(id: string): AgentContext {
  return {
    id,
    role: 'review',
    label: 'Reviewer',
    status: 'working',
    runId: '',
    slotId: null,
    nativeSession: {
      sessionId: `session-${id}`,
      leaseId: `lease-${id}`,
      generation: 'g1',
      commandId: 'review',
      executionNodeId: 'local',
      ownerPrincipalId: 'runner-service',
      acceptedAt: new Date().toISOString(),
    },
  };
}

/** What the engine does on review entry: run `reviewing` with a new live reviewer. */
function engineStartsReviewer(runId: string, reviewerId: string): void {
  const run = getRun(runId)!;
  updateRun(runId, {
    status: 'reviewing',
    steps: run.steps.map((step) =>
      step.name === 'review' ? { ...step, status: 'running' } : step,
    ),
    agentContexts: [...(run.agentContexts ?? []), liveReviewer(reviewerId)],
  });
}

function reviewer(runId: string, id: string): AgentContext | undefined {
  return getRun(runId)?.agentContexts?.find((ctx) => ctx.id === id);
}

function setupFailedReview(project = 'example-mobile-farm'): Run {
  const run = runWithSessionOriginator(service, () =>
    createRun({
      flowType: 'fix-bug',
      project,
      ticketOrPr: 'PROJ-5145',
      transport: 'native',
    }),
  );
  updateRun(run.id, {
    status: 'failed',
    slotId: `supersede-${run.id.slice(0, 8)}`,
    engineState: { generation: 2 },
    artifactBundle: {
      storeId: 'store-1',
      bundleDigest: 'bundle-digest',
      taskKey: 'task-key',
      manifestDigest: 'manifest-digest',
    },
    agentContexts: [{ ...DEV_CONTEXT, runId: run.id }],
    steps: run.steps.map((step) => ({
      ...step,
      status: step.name === 'review' ? 'failed' : 'done',
      ...(step.name === 'monitor' ? { outputs: { signal: 'done' } } : {}),
    })),
  });
  return getRun(run.id)!;
}

function withEngineStartDisabled(t: { after(fn: () => unknown): void }): void {
  const previous = {
    NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT,
    FARMSLOT_DISABLE_RUN_ENGINE_START: process.env.FARMSLOT_DISABLE_RUN_ENGINE_START,
  };
  process.env.NODE_TEST_CONTEXT = '1';
  process.env.FARMSLOT_DISABLE_RUN_ENGINE_START = '1';
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

async function evict(runId: string): Promise<void> {
  if (!getRun(runId)) return;
  // Fixture leases never reached a host; release them so eviction does not wait on a close.
  const releasedAt = new Date().toISOString();
  updateRun(runId, {
    status: 'failed',
    completedAt: releasedAt,
    agentContexts: getRun(runId)!.agentContexts?.map((ctx) =>
      ctx.nativeSession
        ? { ...ctx, nativeSession: { ...ctx.nativeSession, closedAt: releasedAt, releasedAt } }
        : ctx,
    ),
  });
  await deleteRun(runId);
}

test(
  'operator review replay supersedes a hung reviewer whose replay engine still runs',
  { timeout: 5_000 },
  async (t) => {
    withEngineStartDisabled(t);
    hostConfirmsStop = true;
    stops.length = 0;
    const run = setupFailedReview();
    const params = { runId: run.id, stepName: 'review' };
    let hang!: () => void;
    const hungDriver = new Promise<void>((resolve) => {
      hang = resolve;
    });
    t.after(async () => {
      hang();
      await evict(run.id);
    });

    // Prior replay: its engine re-enters review and starts a reviewer that never settles.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const enteredSetup = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const first = runReplayStep(params, () => {}, {
      afterGenerationBump: async () => {
        entered();
        await held;
      },
      startEngine: async (runId) => {
        engineStartsReviewer(runId, 'review-hung');
        await hungDriver;
      },
    });
    await enteredSetup;
    // A truly concurrent setup call still coalesces: no second generation, no second reviewer.
    const duplicate = runReplayStep(params, () => {}, {
      afterGenerationBump: async () => assert.fail('concurrent setup must coalesce'),
      startEngine: async () => assert.fail('concurrent setup must not launch a reviewer'),
    });
    release();
    await Promise.all([first, duplicate]);
    const hungGeneration = getRun(run.id)!.engineState!.generation!;
    assert.equal(getRun(run.id)!.status, 'reviewing');
    assert.equal(reviewer(run.id, 'review-hung')?.status, 'working');

    // Automatic recovery still coalesces onto the live engine.
    await runReplayStep({ ...params, triggeredBy: 'auto-recovery' }, () => {});
    assert.equal(getRun(run.id)!.engineState!.generation, hungGeneration);
    assert.equal(stops.length, 0);

    // The operator replay takes a new generation, stops the hung reviewer, and starts another.
    let replacements = 0;
    await runReplayStep(params, () => {}, {
      startEngine: async (runId) => {
        replacements += 1;
        engineStartsReviewer(runId, 'review-replacement');
      },
    });
    const after = getRun(run.id)!;
    assert.equal(after.engineState!.generation, hungGeneration + 1);
    assert.equal(replacements, 1);
    assert.deepEqual(
      stops.map((stop) => stop.contextId),
      ['review-hung'],
    );
    assert.ok(stops[0].stopUnconfirmedAt, 'stop intent is durable before the host stop');
    const stopped = reviewer(run.id, 'review-hung')!;
    assert.equal(stopped.status, 'failed');
    assert.equal(stopped.nativeSession?.closedAt, 'closed');
    assert.equal(stopped.nativeSession?.stopUnconfirmedAt, undefined);
    assert.equal(reviewer(run.id, 'review-replacement')?.status, 'working');
    // Dev work and retained artifacts survive; nothing was cancelled.
    assert.equal(after.status, 'reviewing');
    assert.deepEqual(after.artifactBundle, run.artifactBundle);
    assert.deepEqual(
      after.agentContexts?.find((ctx) => ctx.id === 'dev-1'),
      { ...DEV_CONTEXT, runId: run.id },
    );
    assert.deepEqual(after.steps.find((step) => step.name === 'monitor')?.outputs, {
      signal: 'done',
    });
  },
);

test(
  'unconfirmed reviewer stop fails the replay closed with its stop marker kept',
  { timeout: 5_000 },
  async (t) => {
    withEngineStartDisabled(t);
    stops.length = 0;
    const run = setupFailedReview();
    t.after(() => evict(run.id));
    engineStartsReviewer(run.id, 'review-stuck');
    hostConfirmsStop = false;
    t.after(() => {
      hostConfirmsStop = true;
    });
    const generation = getRun(run.id)!.engineState!.generation!;

    await assert.rejects(
      runReplayStep({ runId: run.id, stepName: 'review' }, () => {}, {
        startEngine: async () => assert.fail('no replacement while the old reviewer may run'),
      }),
      /review-stuck stop is still unconfirmed/,
    );
    const stuck = reviewer(run.id, 'review-stuck')!;
    assert.equal(stuck.status, 'working');
    assert.ok(stuck.nativeSession?.stopUnconfirmedAt, 'marker protects the lease');
    assert.equal(stuck.nativeSession?.closedAt, undefined);
    // The superseded engine is fenced off; the run waits, undriven, for the next operator replay.
    assert.equal(getRun(run.id)!.status, 'reviewing');
    assert.equal(getRun(run.id)!.engineState!.generation, generation + 1);

    // Once the host confirms, the same replay reconciles the kept marker and proceeds.
    hostConfirmsStop = true;
    let replacements = 0;
    await runReplayStep({ runId: run.id, stepName: 'review' }, () => {}, {
      startEngine: async () => {
        replacements += 1;
      },
    });
    assert.equal(replacements, 1);
    assert.equal(reviewer(run.id, 'review-stuck')?.status, 'failed');
    assert.equal(reviewer(run.id, 'review-stuck')?.nativeSession?.stopUnconfirmedAt, undefined);
  },
);

test('run.pause refuses a live review and names the replay that replaces it', async (t) => {
  const run = setupFailedReview();
  t.after(() => evict(run.id));
  engineStartsReviewer(run.id, 'review-live');
  const before = structuredClone(getRun(run.id));
  await assert.rejects(
    runPause({ runId: run.id }, () => {}),
    /cannot be paused in status: reviewing; replay the review step to replace its reviewer/,
  );
  assert.deepEqual(getRun(run.id), before);
});

/** A warm re-review whose start the gateway could not confirm: the prior session is handed over. */
function setupUncertainReReview(t: { after(fn: () => unknown): void }, reviewerState = {}): Run {
  withEngineStartDisabled(t);
  stops.length = 0;
  hostConfirmsStop = true;
  // A committed project: naming a reviewer reads its review config.
  const run = setupFailedReview('farmslot-farm');
  t.after(() => evict(run.id));
  const now = new Date().toISOString();
  const [prior, next] = [liveReviewer('review-prior'), liveReviewer('review-next')];
  const identity = {
    runner: 'claude',
    model: 'opus',
    effort: 'high' as const,
    runId: run.id,
    reviewId: 'lineage',
    taskFile: 'tasks/t/REVIEW.md',
  };
  updateRun(run.id, {
    status: 'reconciling',
    steps: run.steps.map((step) =>
      step.name === 'review'
        ? {
            ...step,
            status: 'failed',
            inputs: {
              reviewSelection: { runner: 'claude', model: 'opus', effort: 'high', mode: 'warm' },
            },
            outputs: { nativeWorkerOperationUncertain: 'delivery', promptDeliveryUncertain: true },
          }
        : step,
    ),
    agentContexts: [
      ...run.agentContexts!,
      {
        ...prior,
        ...identity,
        status: 'complete',
        reviewLoopNumber: 1,
        reviewResultValidatedAt: now,
        nativeSession: { ...prior.nativeSession!, releasedAt: now },
      },
      {
        ...next,
        ...identity,
        // The review attempt gave up on it; its lease stays open.
        status: 'failed',
        reviewLoopNumber: 2,
        nativeSession: { ...next.nativeSession!, acceptedAt: undefined },
        ...reviewerState,
      },
    ],
  });
  return getRun(run.id)!;
}

const reviewInputs = (runId: string) =>
  getRun(runId)!.steps.find((step) => step.name === 'review')!.inputs!;

test('a review replay reattaches to the reviewer whose start stayed unconfirmed', async (t) => {
  const run = setupUncertainReReview(t);
  let started = 0;
  await runReplayStep({ runId: run.id, stepName: 'review' }, () => {}, {
    startEngine: async () => {
      started += 1;
    },
  });
  assert.equal(started, 1);
  assert.equal(reviewInputs(run.id).adoptReviewerContextId, 'review-next');
  assert.deepEqual(stops, [], 'its result is still wanted');
  assert.equal(reviewer(run.id, 'review-next')?.nativeSession?.closedAt, undefined);
});

test('naming another reviewer stops the unconfirmed one instead', async (t) => {
  const run = setupUncertainReReview(t);
  await runReplayStep({ runId: run.id, stepName: 'review', model: 'sonnet' }, () => {}, {
    startEngine: async () => {},
  });
  assert.equal(reviewInputs(run.id).adoptReviewerContextId, undefined);
  assert.deepEqual(
    stops.map((stop) => stop.contextId),
    ['review-next'],
  );
});

for (const reviewedHead of ['a'.repeat(40), undefined])
  test(`a review replay without a session left ${reviewedHead ? 're-reviews from the last reviewed head' : 'and without a reviewed head starts over COLD'}`, async (t) => {
    const gone = liveReviewer('review-next').nativeSession!;
    const run = setupUncertainReReview(t, {
      nativeSession: { ...gone, closedAt: new Date().toISOString() },
    });
    updateRun(run.id, {
      agentContexts: run.agentContexts!.map((context) =>
        context.id === 'review-prior' ? { ...context, deliveryBaselineRef: reviewedHead } : context,
      ),
    });
    await runReplayStep({ runId: run.id, stepName: 'review' }, () => {}, {
      startEngine: async () => {},
    });
    const inputs = reviewInputs(run.id);
    assert.equal(inputs.adoptReviewerContextId, undefined);
    assert.ok(inputs.freshSessionReason);
    assert.equal(inputs.rereviewOfContextId, reviewedHead && 'review-prior');
    assert.deepEqual(inputs.reviewSelection, {
      runner: 'claude',
      model: 'opus',
      effort: 'high',
      mode: reviewedHead ? 'warm' : 'cold',
    });
  });

test('a second replay reattaches to the same reviewer and stops any other still open', async (t) => {
  const run = setupUncertainReReview(t);
  const replay = () =>
    runReplayStep({ runId: run.id, stepName: 'review' }, () => {}, { startEngine: async () => {} });
  await replay();
  // It failed again before it confirmed anything, beside a reviewer it had started.
  const later = {
    ...reviewer(run.id, 'review-next')!,
    id: 'review-later',
    nativeSession: liveReviewer('review-later').nativeSession!,
  };
  updateRun(run.id, {
    status: 'failed',
    agentContexts: [...getRun(run.id)!.agentContexts!, later],
  });
  await replay();
  assert.equal(reviewInputs(run.id).adoptReviewerContextId, 'review-next');
  assert.deepEqual(
    stops.map((stop) => stop.contextId),
    ['review-later'],
  );
  // While that review runs, a replay replaces it as it does any other.
  updateRun(run.id, { status: 'reviewing' });
  await replay();
  assert.equal(reviewInputs(run.id).adoptReviewerContextId, undefined);
  assert.deepEqual(
    stops.map((stop) => stop.contextId),
    ['review-later', 'review-next'],
  );
});

test('an unconfirmed reviewer is taken over by its recorded name and lease only', async (t) => {
  const run = setupUncertainReReview(t);
  const next = reviewer(run.id, 'review-next')!;
  const other = {
    ...next,
    id: 'review-other',
    nativeSession: liveReviewer('review-other').nativeSession!,
  };
  const contexts = [...run.agentContexts!, other];
  const adopts = (outputs: Record<string, unknown>) =>
    uncertainReviewerToAdopt({
      agentContexts: contexts,
      steps: run.steps.map((step) =>
        step.name === 'review'
          ? { ...step, outputs: { nativeWorkerOperationUncertain: 'delivery', ...outputs } }
          : step,
      ),
    })?.id;
  const named = { nativeWorkerOperationUncertainContextId: 'review-next' };
  assert.equal(adopts(named), 'review-next');
  assert.equal(
    adopts({ ...named, nativeWorkerOperationUncertainLeaseId: 'lease-review-next' }),
    'review-next',
  );
  assert.equal(
    adopts({ ...named, nativeWorkerOperationUncertainLeaseId: 'earlier' }),
    undefined,
    'the context was bound again since',
  );
  assert.equal(adopts({}), undefined, 'either could be meant');
});

test('a pipeline review goes on with its own lineage, whatever a publication review did since', async (t) => {
  const run = setupUncertainReReview(t);
  const prior = { ...reviewer(run.id, 'review-prior')!, deliveryBaselineRef: 'a'.repeat(40) };
  const baseline = (...later: Partial<AgentContext>[]) =>
    lastReviewedBaseline({
      agentContexts: [prior, ...later.map((patch) => ({ ...prior, id: 'later', ...patch }))],
    })?.contextId;
  assert.equal(baseline(), 'review-prior');
  assert.equal(baseline({ deliveryBaselineRef: undefined }), 'review-prior', 'the last known head');
  assert.equal(baseline({ reviewId: 'other', deliveryBaselineRef: undefined }), undefined);

  // The same reviewer then reviewed for publication, and both sessions are gone.
  const publication = {
    ...prior,
    id: 'review-publication',
    reviewId: 'gate',
    artifactScope: 'gate',
    deliveryBaselineRef: 'b'.repeat(40),
  };
  const next = reviewer(run.id, 'review-next')!;
  const closed = { ...next.nativeSession!, closedAt: new Date().toISOString() };
  updateRun(run.id, {
    agentContexts: [
      ...run.agentContexts!.filter((context) => context.role !== 'review'),
      prior,
      publication,
      { ...next, nativeSession: closed },
    ],
  });
  await runReplayStep({ runId: run.id, stepName: 'review' }, () => {}, {
    startEngine: async () => {},
  });
  const inputs = reviewInputs(run.id);
  assert.equal(inputs.rereviewOfContextId, 'review-prior');
  assert.equal((inputs.reviewSelection as { mode?: string }).mode, 'warm');
});

test('a re-review starts from its own round, not an older one of the same session', async (t) => {
  const run = setupUncertainReReview(t);
  const [older, newer] = ['a'.repeat(40), 'b'.repeat(40)];
  const prior = {
    ...reviewer(run.id, 'review-prior')!,
    runnerSessionId: 'shared-session',
    reviewLoopNumber: 2,
  };
  const gateRow: ReviewStatus = {
    id: 'gate-row',
    runner: 'claude',
    model: 'opus',
    mode: 'cold',
    verdict: 'issues',
    unresolvedCount: 1,
    issues: [{ file: 'a.ts', line: 1, description: 'older finding' }],
    loopNumber: 1,
    reviewedHeadSha: older,
    reviewerSessionId: 'shared-session',
    session: {
      mode: 'cold',
      reviewId: 'lineage',
      continuity: 'fresh',
      sessionId: 'shared-session',
    },
  };
  const head = (context: AgentContext) =>
    lastReviewedBaseline({
      agentContexts: [context],
      engineState: { publishGate: { reviews: [gateRow] } },
    })?.headSha;
  assert.equal(head({ ...prior, deliveryBaselineRef: newer }), newer);
  // Without a head of its own it takes the record of its own round only.
  assert.equal(head(prior), undefined);
  assert.equal(head({ ...prior, reviewLoopNumber: 1 }), older);
});

test('a replay asks before it discards reviewers when the record names none', async (t) => {
  const run = setupUncertainReReview(t);
  const next = reviewer(run.id, 'review-next')!;
  updateRun(run.id, {
    agentContexts: [
      ...run.agentContexts!,
      { ...next, id: 'review-other', nativeSession: liveReviewer('review-other').nativeSession! },
    ],
  });
  const replay = (model?: string) =>
    runReplayStep({ runId: run.id, stepName: 'review', ...(model ? { model } : {}) }, () => {}, {
      startEngine: async () => {},
    });
  await assert.rejects(replay(), /review-next, review-other.*with a runner or model named/);
  assert.equal(stops.length, 0);
  await replay('sonnet');
  assert.deepEqual(stops.map((stop) => stop.contextId).sort(), ['review-next', 'review-other']);
});
