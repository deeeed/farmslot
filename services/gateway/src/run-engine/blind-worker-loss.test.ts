// @farmslot:serial — creates and removes real directories under the shared repo `projects/`.
// 2026-12-21: four blind evals lost their workers (SIGTERM, no tmux, no SIGNAL.json) and waited 73
// minutes on a monitor_interactive_handoff nobody answers. A blind trial's lost worker fails it.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { mock, type TestContext } from 'node:test';

import { NATIVE_RUN_WATCH_DEFAULT_STATES, type Run } from '@farmslot/protocol';

import '../core/private-pool.test-support.js';
import '../runtime/mock-pty.test-support.js';

import { loadSlotVars, poolDirectory } from '../core/config.js';
import { farmslotRoot } from '../fleet/state.js';
import { runReason } from '../native-control/session-watch-triggers.js';
import { createRun, getRun, persistRunNow, updateRun } from '../runs/store.js';
import { normalizePersistedRun } from '../runs/store/normalize.js';
import { runsDirectory } from '../runs/store/paths.js';
import { observeRun } from '../runs/store/run-observers.js';

import type { PostDispatchStepContext } from './post-dispatch-steps.js';
import type { MonitorObservations } from './run-monitor.js';
import { deleteTestRunIfPresent } from './test-fixtures.js';

/** ssh's own exit code: the read says nothing about the file. */
let transportDown = false;
const slotOps = await import('../host-services/monitor-slot-ops.js');
mock.module('../host-services/monitor-slot-ops.js', {
  namedExports: {
    ...slotOps,
    readMonitorSignalFile: async (...args: Parameters<typeof slotOps.readMonitorSignalFile>) =>
      transportDown
        ? { stdout: '', stderr: '', exitCode: 255 }
        : slotOps.readMonitorSignalFile(...args),
  },
});
const { executeMonitorStep } = await import('./post-dispatch-steps.js');
const { monitorRun, probeWorkerSignalForRun, resolveMonitorDecision } =
  await import('./run-monitor.js');

const SIGNAL_AT = '2026-12-21T00:00:00.000Z';

async function fixture(
  t: TestContext,
  blind: boolean,
  workerTerminal?: { requireSignal: boolean },
) {
  const project = `blind-loss-${randomUUID()}`;
  const projectDir = path.join(farmslotRoot(), 'projects', project);
  const poolFile = path.join(poolDirectory(), `${project}.json`);
  const worker = await mkdtemp(path.join(os.tmpdir(), 'blind-loss-'));
  const taskDir = path.join(projectDir, 'tasks/dev/fixture');
  const slotId = `${project}-slot`;
  const controller = new AbortController();
  const run = createRun({ project, flowType: 'dev', ticketOrPr: 'EVAL-LOSS', runner: 'codex' });
  t.after(async () => {
    controller.abort();
    for (const decision of getRun(run.id)?.decisions ?? [])
      if (!decision.resolvedAt) resolveMonitorDecision(decision.id, 'abort');
    await deleteTestRunIfPresent(run.id);
    await rm(projectDir, { recursive: true, force: true });
    await rm(poolFile, { force: true });
    await rm(worker, { recursive: true, force: true });
  });
  await mkdir(taskDir, { recursive: true });
  await mkdir(poolDirectory(), { recursive: true });
  await writeFile(
    path.join(projectDir, 'project.json'),
    JSON.stringify({
      name: project,
      monitoring: { poll_interval_min: 1 / 60_000 },
      ...(workerTerminal ? { worker_terminal: workerTerminal } : {}),
    }),
  );
  await writeFile(
    poolFile,
    JSON.stringify({
      machine: 'localhost',
      project,
      host: 'localhost',
      ssh_user: os.userInfo().username,
      platform: 'cli',
      slots: [{ id: slotId, enabled: true, repo: worker, session: slotId }],
    }),
  );
  await writeFile(path.join(taskDir, 'TASK.md'), '# Worker\n');
  const signalFile = path.join(worker, 'SIGNAL.json');
  // The signal the killed worker left behind: still running.
  await writeFile(
    signalFile,
    JSON.stringify({ status: 'running', attemptId: 'attempt', timestamp: SIGNAL_AT }),
  );
  updateRun(run.id, {
    status: 'monitoring',
    slotId,
    taskFile: path.join(taskDir, 'TASK.md'),
    completionPolicy: 'artifact-only',
    agentContexts: [
      {
        id: 'worker',
        role: 'dev',
        label: 'Worker',
        runner: 'codex',
        status: 'working',
        runId: run.id,
        slotId,
        signalAttemptId: 'attempt',
        signalFile,
        taskFile: path.join(worker, 'TASK.md'),
      },
    ],
    ...(blind
      ? {
          engineState: {
            evalExperiment: {
              experimentId: 'loss',
              experimentKey: 'loss',
              experimentManifestPath: '/fixture/experiment.json',
              packagePath: '/fixture/package.json',
              candidateStrategyFingerprint: 'loss',
              trialId: run.id,
              blind: {
                version: 1,
                baseSha: 'a'.repeat(40),
                problemDigest: 'fixture',
                referenceCommits: [],
                referencePatchId: 'fixture',
                forbiddenInputs: [],
              },
            },
          },
        }
      : {}),
  });
  const watch = (observations: MonitorObservations) =>
    monitorRun(run.id, slotId, controller.signal, observations);
  return { run, slotId, signalFile, watch };
}

/** A worker found gone at monitor start, or one that worked first and then went away. */
function lostWorker(phase: 'startup' | 'later', status: 'idle' | 'no-tmux'): MonitorObservations {
  let looks = 0;
  return {
    workerStatus: async () => (phase === 'later' && ++looks === 1 ? 'working' : status),
    waitForWorker: async () => status,
    violations: async () => [],
  };
}

for (const phase of ['startup', 'later'] as const)
  for (const status of ['no-tmux', 'idle'] as const)
    test(
      `a blind trial whose worker is ${status} at ${phase} fails without a decision`,
      { timeout: 4000 },
      async (t) => {
        const f = await fixture(t, true);
        const result = await f.watch(lostWorker(phase, status));
        assert.equal(result.exitReason, 'error');
        assert.equal(
          result.failureReason,
          `Blind trial worker exited without a terminal signal (${status})`,
        );
        assert.deepEqual(getRun(f.run.id)!.decisions, []);
      },
    );

test(
  'a blind trial whose native host stopped waits for its resume, then goes on',
  { timeout: 4000 },
  async (t) => {
    const f = await fixture(t, true);
    let worker: 'stopped' | 'resumed' | 'gone' = 'stopped';
    const status = async () => (worker === 'resumed' ? 'working' : 'idle');
    const stoppedAt = new Date(Date.now() - 60_000).toISOString();
    const waits: Array<ReturnType<typeof getRun>> = [];
    const result = await f.watch({
      workerStatus: status,
      waitForWorker: status,
      hostLoss: async () => {
        if (worker === 'gone') return null;
        // The wait published by the polls before this one.
        waits.push(structuredClone(getRun(f.run.id)));
        if (waits.length === 4) worker = 'resumed';
        // The resume lands between the probe that missed the worker and this read.
        return worker === 'resumed' ? 'working' : { stoppedAt };
      },
      violations: async () => {
        assert.equal(worker, 'resumed', 'a stopped worker is not nudged');
        assert.equal(getRun(f.run.id)!.waitingForOperator, undefined, 'the resume ends the wait');
        worker = 'gone';
        return [];
      },
    });
    // A later loss of its own is judged as one, not against the earlier host stop.
    assert.equal(
      result.failureReason,
      'Blind trial worker exited without a terminal signal (idle)',
    );
    const held = waits.at(-1)!;
    assert.equal(held!.status, 'monitoring');
    assert.equal(held!.waitingForOperator?.cause, 'native-host-stopped');
    assert.equal(
      Date.parse(held!.waitingForOperator!.resumeBy!) - Date.parse(stoppedAt),
      15 * 60_000,
    );
    assert.deepEqual(getRun(f.run.id)!.decisions, []);
  },
);

test('a blind trial nobody resumed after its host stopped fails and says so', async (t) => {
  const f = await fixture(t, true);
  const result = await f.watch({
    ...lostWorker('later', 'idle'),
    hostLoss: async () => ({ stoppedAt: new Date(Date.now() - 16 * 60_000).toISOString() }),
  });
  assert.equal(
    result.failureReason,
    'Blind trial worker was not resumed within 15 minutes of its native host stopping',
  );
});

for (const gone of ['its worker', 'its host stop', 'its signal'] as const)
  test(
    `the resume window ends on time when ${gone} cannot be read`,
    { timeout: 4000 },
    async (t) => {
      const f = await fixture(t, true);
      t.after(() => {
        transportDown = false;
      });
      const stoppedAt = new Date(Date.now() - 15 * 60_000 + 700).toISOString();
      const loss = { stoppedAt };
      // A gateway holds the run, then goes away.
      const before = new AbortController();
      const held = monitorRun(f.run.id, f.slotId, before.signal, {
        ...lostWorker('startup', 'idle'),
        hostLoss: async () => loss,
      });
      while (!getRun(f.run.id)!.waitingForOperator)
        await new Promise((done) => setTimeout(done, 5));
      await persistRunNow(getRun(f.run.id)!, 'test');
      const stored = await readFile(path.join(runsDirectory(), `${f.run.id}.json`), 'utf8');
      before.abort();
      await held;
      // The next one reads it back as the store loads it: a live wait is dropped.
      const loaded = JSON.parse(stored) as Run;
      normalizePersistedRun(loaded);
      assert.equal(loaded.waitingForOperator, undefined);
      updateRun(f.run.id, { waitingForOperator: undefined, monitorState: loaded.monitorState });
      transportDown = gone === 'its signal';
      const status = async () => (gone === 'its worker' ? 'unknown' : 'idle');
      const result = await f.watch({
        workerStatus: status,
        waitForWorker: status,
        violations: async () => [],
        hostLoss: async () => {
          if (gone === 'its host stop') throw new Error('node unreachable');
          return loss;
        },
      });
      assert.equal(result.exitReason, 'error');
      assert.match(result.failureReason ?? '', /was not resumed within 15 minutes/);
      assert.equal(/state is unconfirmed/.test(result.failureReason!), gone === 'its worker');
      assert.ok(Date.now() >= Date.parse(stoppedAt) + 15 * 60_000, 'never early');
    },
  );

test('a confirmed resume ends the window, also when the host is lost from view next', async (t) => {
  const f = await fixture(t, true);
  const stoppedAt = new Date(Date.now() - 15 * 60_000 + 200).toISOString();
  const finished = Symbol('finished');
  let reads = 0;
  let polls = 0;
  const result = await f
    .watch({
      workerStatus: async () => {
        if (reads < 2) return 'idle';
        // Unanswered until well past the old deadline, then seen at work.
        if (Date.now() < Date.parse(stoppedAt) + 15 * 60_000 + 100) return 'unknown';
        if (++polls === 1) return 'working';
        throw finished;
      },
      waitForWorker: async () => 'idle',
      violations: async () => [],
      hostLoss: async () => (++reads === 1 ? { stoppedAt } : 'working'),
    })
    .catch((error: unknown) => error);
  assert.equal(result, finished, 'the trial went on');
  assert.equal(getRun(f.run.id)!.monitorState?.hostLoss, undefined);
});

test('a run that may finish without a signal still asks its operator after a host stop', async (t) => {
  const f = await fixture(t, false, { requireSignal: false });
  const monitoring = f.watch({
    ...lostWorker('startup', 'idle'),
    hostLoss: async () => ({ stoppedAt: new Date().toISOString() }),
  });
  while (!getRun(f.run.id)!.decisions.length) await new Promise((done) => setTimeout(done, 5));
  const [decision] = getRun(f.run.id)!.decisions;
  assert.equal(decision!.type, 'monitor_interactive_handoff');
  resolveMonitorDecision(decision!.id, 'abort');
  assert.equal((await monitoring).exitReason, 'aborted');
});

test('a present signal file that cannot be read is unreadable, not missing', async (t) => {
  const f = await fixture(t, true);
  await chmod(f.signalFile, 0o000);
  assert.equal((await probeWorkerSignalForRun(f.run.id, f.slotId)).code, 'unreadable');
  await chmod(f.signalFile, 0o600);
  const directory = path.dirname(f.signalFile);
  await chmod(directory, 0o000);
  const hidden = await probeWorkerSignalForRun(f.run.id, f.slotId);
  await chmod(directory, 0o700);
  assert.equal(hidden.code, 'unreadable', 'an unsearchable directory proves nothing');
  // The same through a link on the path: the link's own parent stays searchable.
  const locked = `${directory}-locked`;
  t.after(() => rm(locked, { recursive: true, force: true }));
  await mkdir(path.join(locked, 'task'), { recursive: true });
  await rename(f.signalFile, path.join(locked, 'task', 'SIGNAL.json'));
  const link = path.join(directory, 'linked');
  await symlink(path.join(locked, 'task'), link);
  const vars = await loadSlotVars(f.slotId);
  const linked = path.join(link, 'SIGNAL.json');
  assert.equal((await slotOps.readMonitorSignalFile(vars, linked)).exitCode, 0);
  await chmod(locked, 0o000);
  const behindLink = await slotOps.readMonitorSignalFile(vars, linked);
  await chmod(locked, 0o700);
  assert.equal(behindLink.exitCode, 1, 'a link that cannot be followed proves nothing');
  assert.equal((await probeWorkerSignalForRun(f.run.id, f.slotId)).code, 'missing');
  await rm(directory, { recursive: true });
  assert.equal((await probeWorkerSignalForRun(f.run.id, f.slotId)).code, 'missing');
});

test('a project that lets workers finish without a signal still fails a lost trial', async (t) => {
  const f = await fixture(t, true, { requireSignal: false });
  const result = await f.watch(lostWorker('startup', 'no-tmux'));
  assert.match(result.failureReason ?? '', /without a terminal signal/);
});

test(
  'a normal run whose worker is gone still hands off, and that wakes a default run watch',
  { timeout: 4000 },
  async (t) => {
    const f = await fixture(t, false);
    const spec = {
      kind: 'run' as const,
      runId: f.run.id,
      states: [...NATIVE_RUN_WATCH_DEFAULT_STATES],
    };
    const woken = new Promise<string>((resolve) => {
      const stop = observeRun(f.run.id, (transition) => {
        const reason = runReason(spec, transition);
        if (reason) resolve(reason);
      });
      t.after(stop);
    });
    const monitoring = f.watch(lostWorker('startup', 'no-tmux'));
    assert.match(await woken, /needs a decision: monitor_interactive_handoff "/);
    const [decision] = getRun(f.run.id)!.decisions;
    assert.equal(decision?.type, 'monitor_interactive_handoff');
    resolveMonitorDecision(decision!.id, 'abort');
    assert.equal((await monitoring).exitReason, 'aborted');
  },
);

test(
  'a signal the slot could not read is rechecked, never taken for a missing one',
  { timeout: 4000 },
  async (t) => {
    const f = await fixture(t, true);
    // The slot's transport is down first; once it is back, the finished signal is there.
    transportDown = true;
    t.after(() => {
      transportDown = false;
    });
    assert.equal((await probeWorkerSignalForRun(f.run.id, f.slotId)).code, 'unreadable');
    let confirmations = 0;
    const result = await f.watch({
      ...lostWorker('startup', 'no-tmux'),
      waitForWorker: async () => {
        if (++confirmations === 2) {
          transportDown = false;
          await writeFile(
            f.signalFile,
            JSON.stringify({
              status: 'failed',
              reason: 'worker verdict',
              attemptId: 'attempt',
              timestamp: SIGNAL_AT,
            }),
          );
        }
        return 'no-tmux';
      },
    });
    assert.equal(result.failureReason, undefined);
    assert.equal(result.workerSignal?.reason, 'worker verdict');
    assert.deepEqual(getRun(f.run.id)!.decisions, []);
  },
);

test(
  'the lost worker fails the monitor step after its output and usage are kept',
  { timeout: 4000 },
  async (t) => {
    const f = await fixture(t, true);
    const kept: string[] = [];
    const terminals: Array<Parameters<PostDispatchStepContext['monitorTerminalError']>[0]> = [];
    const context: PostDispatchStepContext = {
      activeMonitors: new Map(),
      blockedRunError: (message) => new Error(message),
      broadcastFn: () => {},
      createEngineDecision: async () => assert.fail('nobody is asked'),
      executeNoChangeGate: async () => {},
      executePublishGateReviewPlan: async () => ({ reviewIds: [] }),
      executeReadyGate: async () => 'ready',
      executeReviewGate: async () => {},
      getDiffStat: async () => ({ files: 0, additions: 0, deletions: 0 }),
      interactiveLightweightSkipOutputs: () => ({}),
      isHumanGateEnabled: async () => true,
      monitorTerminalError: (args) => {
        terminals.push(args);
        return new Error(args.reason);
      },
      refreshRunLinks: async () => {},
      stepPartialIO: new Map(),
      deferTerminalSlotRelease: () => {},
      monitorRunForStep: (runId, slotId, signal) =>
        monitorRun(runId, slotId, signal, lostWorker('startup', 'no-tmux')),
      // A failed copy is recorded on the output and never hides the failure or skips the usage.
      captureEvalWorkerOutput: async () => {
        kept.push('output');
        throw new Error('mirror lost');
      },
      extractEvalWorkerCost: async (runId) => {
        kept.push('usage');
        updateRun(runId, { metrics: { ...getRun(runId)!.metrics, sessionTotalTokens: 42 } });
        return {
          costUsd: null,
          inputTokens: null,
          outputTokens: null,
          totalTokens: 42,
          turns: null,
          cacheCreation: null,
          cacheRead: null,
          actualModel: null,
        };
      },
    };
    await assert.rejects(executeMonitorStep(f.run.id, context), /without a terminal signal/);
    assert.deepEqual(kept, ['output', 'usage']);
    assert.equal(terminals.length, 1);
    assert.equal(terminals[0]!.status, 'failed');
    assert.equal(terminals[0]!.outcome, 'failure');
    assert.equal(terminals[0]!.stepOutputs.exitReason, 'error');
    const run = getRun(f.run.id)!;
    assert.equal(run.output?.captureError, 'mirror lost');
    assert.equal(run.metrics.sessionTotalTokens, 42);
    assert.equal(run.engineState?.evalExperiment?.blind?.firstOutput, undefined);
    assert.deepEqual(run.decisions, []);
    assert.equal(context.activeMonitors.size, 0);
  },
);
