// A hung native reviewer (run 2ee4401c) must be replaceable without `run.cancel`: an operator
// `replayStep("review")` supersedes the replay whose engine started it, stops the live reviewer
// fail-closed, and launches a replacement; `run.pause` works during `reviewing`.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { AgentContext, Principal, Run } from '@farmslot/protocol';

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
const { runPause, runResumeTransitionLocked } = await import('./lifecycle-control.js');
const { runReplayStep } = await import('./replay-step.js');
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

function setupFailedReview(): Run {
  const run = runWithSessionOriginator(service, () =>
    createRun({
      flowType: 'fix-bug',
      project: 'example-mobile-farm',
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

test(
  'run.pause during reviewing, then resume re-drives review or replay replaces the reviewer',
  { timeout: 5_000 },
  async (t) => {
    withEngineStartDisabled(t);
    hostConfirmsStop = true;
    stops.length = 0;
    const run = setupFailedReview();
    t.after(() => evict(run.id));
    engineStartsReviewer(run.id, 'review-paused');

    await runPause({ runId: run.id }, () => {});
    assert.equal(getRun(run.id)!.status, 'paused');
    assert.equal(stops.length, 0, 'pause alone leaves the reviewer for resume to re-attach');

    // Resume re-enters the running review step under a new generation.
    const redriven: Array<{ generation: number }> = [];
    const ack = await runResumeTransitionLocked(
      { runId: run.id },
      () => {},
      {},
      {
        nudgeMonitor: async () => assert.fail('review resume does not nudge a monitor'),
        replayGate: async () => assert.fail('no gate replay'),
        redrive: async (runId, generation) => {
          redriven.push({ generation });
          return {
            runId,
            generation,
            stepName: 'review',
            status: 'reviewing',
            acknowledgedAt: new Date().toISOString(),
          };
        },
      },
    );
    assert.equal(ack.stepName, 'review');
    assert.equal(getRun(run.id)!.status, 'reviewing');
    assert.equal(redriven.length, 1);

    // Paused again, an operator replay stops the reviewer and launches a replacement.
    await runPause({ runId: run.id }, () => {});
    let replacements = 0;
    await runReplayStep({ runId: run.id, stepName: 'review' }, () => {}, {
      startEngine: async (runId) => {
        replacements += 1;
        engineStartsReviewer(runId, 'review-after-pause');
      },
    });
    assert.equal(replacements, 1);
    assert.deepEqual(
      stops.map((stop) => stop.contextId),
      ['review-paused'],
    );
    assert.equal(reviewer(run.id, 'review-paused')?.status, 'failed');
    assert.equal(reviewer(run.id, 'review-after-pause')?.status, 'working');
    assert.equal(getRun(run.id)!.status, 'reviewing');
  },
);
