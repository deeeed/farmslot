// A review waiting on its worker's fix never blocks a restart drain, over the real gateway server:
// the real retry loop polls a real REVIEW-FIX-SIGNAL.json through the daemon's real drain gate and
// exec. Only the worker's and the reviewer's own turns are scripted.
process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import {
  FLOW_STEPS,
  type GatewayDrainStatusResult,
  Methods,
  type NodeDrainStatusResult,
  PipelineSteps as S,
  type RequestFrame,
  type Run,
} from '@farmslot/protocol';

const { privatePool } = await import('../core/private-pool.test-support.js');
await import('../runtime/mock-pty.test-support.js');
const { loadSlotVars } = await import('../core/config.js');
const { rewriteStatusFile } = await import('../core/state.js');
const { cancelGatewayDrain, cancelMachineDrain, gatewayDrainStatus } =
  await import('../core/gateway-drain.js');
const { beginGatewayShutdown } = await import('../core/gateway-shutdown.js');
const { createRun, getRun, runsDirectory, updateRun } = await import('../runs/store.js');
type ReviewResult = import('../review/orchestrator/types.js').ReviewResult;
const { runReviewRetryLoop } = await import('../review/orchestrator.js');
const { PRODUCTION_DEPS } = await import('../review/orchestrator/retry-deps.js');
const { withNativeReviewOperation } = await import('../review/native-review-operation.js');
const { StepDrainAbandonedError, suspendStepDrainDuringWait, withStepDrainAdmission } =
  await import('../run-engine/drain-admission.js');
const { awaitReviewFixSignal } = await import('../run-engine/review-fix-wait.js');
const { deleteTestRunIfPresent } = await import('../run-engine/test-fixtures.js');
const { NodeDrain } = await import('../../../node/src/drain.js');
const { exec } = await import('../../../node/src/commands/exec.js');
const { connect, request, startServer } = await import('./drain-rpc.test-support.js');

const TURN = 'fix-session:1';
const SENT_AT = '2026-12-28T09:00:00.000Z';
let machines = 0;

async function until(check: () => boolean): Promise<void> {
  while (!check()) await nextTurn();
}

/** A run whose REVIEW step sent its findings back and whose worker accepted the fix. */
function fixingRun(slotId?: string): Run {
  const run = createRun({
    project: 'review-fix-drain-fixture',
    flowType: 'fix-bug',
    mode: 'validation',
    ticketOrPr: 'REVIEW-FIX-DRAIN',
    runner: 'scripted',
    scripted: { mode: 'scenario', scenario: 'late-ack' },
    ...(slotId ? { slotId } : {}),
  });
  const steps: readonly string[] = FLOW_STEPS['fix-bug'];
  return updateRun(run.id, {
    status: 'reviewing',
    steps: run.steps.map((step) => ({
      ...step,
      status:
        step.name === S.REVIEW
          ? 'running'
          : steps.indexOf(step.name) < steps.indexOf(S.REVIEW)
            ? 'done'
            : 'pending',
    })),
  });
}

/** What a confirmed fix delivery leaves on the run. */
function recordAcceptedFix(runId: string): void {
  updateRun(runId, {
    status: 'fixing',
    agentContexts: [
      {
        id: 'review-fix',
        role: 'review-fix',
        label: 'Review fix',
        status: 'working',
        runId,
        slotId: getRun(runId)!.slotId,
        updatedAt: SENT_AT,
        runner: 'scripted',
        promptDeliveryStartedAt: SENT_AT,
        promptAcceptance: {
          runner: 'scripted',
          deliveryStartedAt: SENT_AT,
          turnToken: TURN,
          observedAt: 0,
          sessionId: 'fix-session',
          sessionPath: '/fix-session',
        },
      },
    ],
  });
}

/** Drive one fix round of the real retry loop under the REVIEW step's real drain admission. */
async function fixRound(t: TestContext) {
  const machine = `review-fix-drain-node-${++machines}`;
  const harness = await startServer();
  const repo = mkdtempSync(join(tmpdir(), 'farmslot-review-fix-drain-'));
  mkdirSync(join(repo, 'tasks/fix'), { recursive: true });
  const daemon = new NodeDrain();
  const polls = { answered: 0, refused: 0 };
  const node = await connect(harness.url);
  await request(node, Methods.AUTH_CONNECT, { clientKind: 'node' });
  node.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as RequestFrame;
    if (frame.type !== 'req') return;
    const send = (id: string, ok: boolean, payload?: unknown, error?: string, code?: string) => {
      if (frame.method === 'exec') polls[ok ? 'answered' : 'refused'] += 1;
      node.send(
        JSON.stringify({
          type: 'res',
          id,
          ok,
          payload,
          error: ok ? undefined : { code, message: error },
        }),
      );
    };
    void daemon.handle(frame, node, send, undefined, async (admitted) => {
      if (admitted.method !== 'exec') return send(admitted.id, true, {});
      const { cmd, cwd } = admitted.params as { cmd: string; cwd?: string };
      send(admitted.id, true, await exec({ cmd, cwd, timeout: 5_000 }));
    });
  });
  assert.equal((await request(node, 'node.connect', { machine, pid: 1 })).ok, true);
  const operator = await connect(harness.url);
  await request(operator, Methods.AUTH_CONNECT, { clientKind: 'ui' });

  const slotId = `${machine}-slot`;
  const run = fixingRun(slotId);
  // The run owns a remote slot, so every slot read goes through the node above.
  writeFileSync(
    join(privatePool, `${machine}.json`),
    JSON.stringify({
      machine,
      project: 'review-fix-drain-fixture',
      platform: 'browser',
      os: 'darwin',
      // The fake node answers only the older exec RPC.
      env: { FARMSLOT_NODE_LINK_ENABLED: '0' },
      host: `${machine}.invalid`,
      ssh_user: 'test',
      slots: [{ id: slotId, repo, session: slotId }],
    }),
  );
  await rewriteStatusFile((state) => ({
    ...state,
    slots: [...(state?.slots ?? []), { slot: slotId, current_run_id: run.id }],
  }));
  const vars = await loadSlotVars(slotId);
  const reviewCensus: string[][] = [];
  let restores = 0;
  const drive = withNativeReviewOperation(run, () =>
    withStepDrainAdmission(
      run.id,
      S.REVIEW,
      0,
      () => {},
      undefined,
      (): Promise<ReviewResult | undefined> =>
        runReviewRetryLoop({
          vars,
          taskDir: 'tasks/fix',
          slotId,
          runId: run.id,
          start: Date.now(),
          workerRunner: 'scripted',
          reviewRunner: 'scripted',
          model: 'scripted',
          maxRetries: 2,
          reviewTimeoutMs: 5_000,
          reviewResult: {
            verdict: 'issues',
            issues: [{ file: 'a.ts', line: 1, description: 'Wrong value', severity: 'major' }],
          },
          retryCount: 0,
          validationDepth: 'static-code',
          deps: {
            ...PRODUCTION_DEPS,
            isWorkerAlive: async () => true,
            getWorkerContextPct: async () => null,
            captureHeadSha: async () => 'a'.repeat(40),
            sendFeedbackToWorker: async () => {
              recordAcceptedFix(run.id);
              return { signalBaseline: '', turnToken: TURN };
            },
            fixTurnIsActive: async () => true,
            fixHasActivity: async () => true,
            startProgressWatcher: () => ({ stop() {} }),
            markAgentContextStatus: async () => {},
            unwatchContext: async () => {},
            restoreWorkerChecklistTargetFromSlot: async () => {
              restores += 1;
            },
            captureFixDelta: async () => ({
              snapshot: { source: 'unavailable', capturedAt: SENT_AT },
              artifactPaths: [],
            }),
            runReviewAgent: async () => {
              reviewCensus.push(gatewayDrainStatus().blocking.map((b) => `${b.runId}:${b.step}`));
              return { verdict: 'pass', issues: [] };
            },
          },
        }),
    ),
  );
  // Each test observes the drive's outcome; a round that ends before its first poll fails setup.
  let ended: unknown;
  drive.then(
    () => (ended = new Error('the fix round ended before its first poll')),
    (error: unknown) => (ended = error),
  );
  t.after(async () => {
    cancelGatewayDrain();
    cancelMachineDrain(machine);
    updateRun(run.id, { status: 'cancelled' });
    await Promise.allSettled([drive]);
    await harness.close();
    await rewriteStatusFile((state) => ({
      ...state,
      slots: (state?.slots ?? []).filter((slot) => slot.slot !== slotId),
    }));
    await deleteTestRunIfPresent(run.id);
    rmSync(repo, { recursive: true, force: true });
  });
  await until(() => polls.answered > 0 || ended !== undefined);
  if (ended) throw ended;
  assert.equal(getRun(run.id)?.status, 'fixing');
  return {
    run,
    drive,
    polls,
    reviewCensus,
    restores: () => restores,
    finishFix: () =>
      writeFileSync(
        join(repo, 'tasks/fix/REVIEW-FIX-SIGNAL.json'),
        JSON.stringify({ status: 'complete', outcome: 'success', timestamp: SENT_AT }),
      ),
    held: () =>
      until(() =>
        /Held until drain ends/.test(
          getRun(run.id)?.steps.find((step) => step.name === S.REVIEW)?.detail ?? '',
        ),
      ),
    gatewayDrain: async (action: string) =>
      (await request(operator, Methods.GATEWAY_DRAIN, { action }))
        .payload as GatewayDrainStatusResult,
    nodeDrain: async (action: string) =>
      (await request(operator, Methods.NODE_DRAIN, { machine, action }))
        .payload as NodeDrainStatusResult,
  };
}

test(
  'gateway.drain is drained at once during a fix wait; the re-review waits the drain out',
  { timeout: 5000 },
  async (t) => {
    const round = await fixRound(t);
    const begun = await round.gatewayDrain('begin');
    assert.equal(begun.drained, true, 'a worker applying fixes never blocks a drain');
    assert.deepEqual(begun.blocking, []);

    round.finishFix();
    await round.held();
    assert.deepEqual(round.reviewCensus, [], 'no re-review starts while draining');
    assert.equal((await round.gatewayDrain('status')).drained, true);

    await round.gatewayDrain('cancel');
    const result = await round.drive;
    assert.equal(result?.verdict, 'pass');
    assert.deepEqual(round.reviewCensus, [[`${round.run.id}:review`]], 're-review is counted');
    assert.deepEqual(gatewayDrainStatus().blocking, []);
  },
);

test(
  'node.drain is drained during a fix wait, whose refused polls resume after the drain',
  { timeout: 5000 },
  async (t) => {
    const round = await fixRound(t);
    let begun = await round.nodeDrain('begin');
    assert.deepEqual(begun.blocking, []);
    // Only a poll the daemon had already admitted can still be finishing.
    while (!begun.drained) begun = await round.nodeDrain('status');
    round.finishFix();
    await until(() => round.polls.refused > 2);
    assert.deepEqual(round.reviewCensus, []);
    assert.equal(getRun(round.run.id)?.status, 'fixing', 'a refused poll is not a failed fix');

    await round.nodeDrain('cancel');
    const result = await round.drive;
    assert.equal(result?.verdict, 'pass');
    assert.equal(round.reviewCensus.length, 1);
  },
);

for (const status of ['cancelled', 'paused'] as const)
  test(
    `a fix held by a drain ends without a re-review once ${status}`,
    { timeout: 5000 },
    async (t) => {
      const round = await fixRound(t);
      await round.gatewayDrain('begin');
      round.finishFix();
      await round.held();
      updateRun(round.run.id, { status });
      await assert.rejects(round.drive, StepDrainAbandonedError);
      assert.deepEqual(round.reviewCensus, []);
      assert.equal(round.restores(), 0, 'nothing is written to the slot');
      assert.equal((await round.gatewayDrain('status')).drained, true);
    },
  );

const boundaries: Array<[string, Partial<Run>]> = [
  ['an unrecorded delivery', { agentContexts: [] }],
  [
    'an eval trial without an open fix turn',
    {
      engineState: {
        evalExperiment: {
          experimentId: 'experiment',
          experimentKey: 'experiment',
          experimentManifestPath: 'experiment.json',
          packagePath: 'package',
          candidateStrategyFingerprint: 'strategy',
          trialId: 'trial',
        },
      },
    },
  ],
  [
    'an open operator card',
    {
      decisions: [
        {
          id: 'card',
          type: 'engine_review_complete',
          title: 'Review complete',
          description: 'Waiting for the operator',
          actions: [],
          createdAt: SENT_AT,
        },
      ],
    },
  ],
  ['a running reviewer', { status: 'reviewing' }],
];
for (const [name, change] of boundaries)
  test(`${name} keeps the review in the census: a restart would not resume it`, async (t) => {
    const run = fixingRun();
    t.after(() => deleteTestRunIfPresent(run.id));
    recordAcceptedFix(run.id);
    updateRun(run.id, change);
    await withStepDrainAdmission(
      run.id,
      S.REVIEW,
      0,
      () => {},
      undefined,
      () =>
        awaitReviewFixSignal(run.id, TURN, 1, async () => {
          assert.deepEqual(
            gatewayDrainStatus().blocking.map((b) => b.runId),
            [run.id],
          );
        }),
    );
  });

test('what recovery resumes from is on disk before the review leaves the census', async (t) => {
  const run = fixingRun();
  t.after(() => deleteTestRunIfPresent(run.id));
  recordAcceptedFix(run.id);
  await withStepDrainAdmission(
    run.id,
    S.REVIEW,
    0,
    () => {},
    undefined,
    () =>
      awaitReviewFixSignal(run.id, TURN, 2, async () => {
        // Read at once: a background write queued by the update has not landed yet.
        const file = join(runsDirectory(), `${run.id}.json`);
        const saved = JSON.parse(readFileSync(file, 'utf8')) as Run;
        assert.deepEqual(gatewayDrainStatus().blocking, []);
        assert.equal(saved.status, 'fixing');
        assert.equal(saved.agentContexts?.[0]?.promptAcceptance?.turnToken, TURN);
        assert.deepEqual(saved.engineState?.reviewFixRetry, {
          attempt: 0,
          retryCount: 2,
          turnToken: TURN,
        });
      }),
  );
});

test('a wait that fails after its run was cancelled reports the abandoned step first', async (t) => {
  const run = fixingRun();
  t.after(() => deleteTestRunIfPresent(run.id));
  const failure = new Error('poll failed');
  await assert.rejects(
    withStepDrainAdmission(
      run.id,
      S.REVIEW,
      0,
      () => {},
      undefined,
      () =>
        suspendStepDrainDuringWait(async () => {
          updateRun(run.id, { status: 'cancelled' });
          throw failure;
        }),
    ),
    (error: unknown) => error instanceof StepDrainAbandonedError && error.cause === failure,
  );
});

// Last: a shutdown cannot be undone in this process.
test('a fix that finishes during shutdown is left for recovery', { timeout: 5000 }, async (t) => {
  const round = await fixRound(t);
  await round.gatewayDrain('begin');
  beginGatewayShutdown();
  round.finishFix();
  await assert.rejects(round.drive, StepDrainAbandonedError);
  assert.deepEqual(round.reviewCensus, []);
  assert.equal(round.restores(), 0);
  assert.equal(getRun(round.run.id)?.status, 'fixing', 'startup recovery re-enters REVIEW');
});
