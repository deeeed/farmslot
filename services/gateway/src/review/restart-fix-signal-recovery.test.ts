import assert from 'node:assert/strict';
import { mock, test, type TestContext } from 'node:test';

import { type AgentContext, FLOW_STEPS, type ReviewIssue, type Run } from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import type { RawProjectJson } from '../core/config.js';
import type { RunRecoveryCollaborators } from '../run-engine/recovery.js';
import { partialNodeFixture } from '../runners/partial-node.test-support.js';
import { makeVars } from '../runners/test-fixtures.js';

// TAT-4033 6148c5e5: the worker's report opened an output review at 16:57Z, then the review
// sent 2 findings back. The 17:26Z reload landed mid-fix and recovery only re-presented the
// output review, so the 17:31Z REVIEW-FIX-SIGNAL of the live attempt was never consumed.
const vars = makeVars({ slotId: 'restart-fix-signal', projectName: 'restart-fix-signal' });
const CURRENT_ATTEMPT = 'b9fd7464-cd6e-4058-abfd-12a558c6a7ae';
const finishedCurrentAttempt = {
  attemptId: CURRENT_ATTEMPT,
  status: 'complete',
  outcome: 'success',
  disposition: 'fixed',
  timestamp: '2026-11-01T17:31:26.927Z',
};
// REVIEW-FIX-SIGNAL.json is reused by every fix pass in the task dir: an earlier pass's
// finished signal is still on disk when the live attempt starts.
const finishedEarlierAttempt = {
  attemptId: '7f3c2a10-earlier-fix-attempt',
  status: 'complete',
  outcome: 'success',
  timestamp: '2026-11-01T16:59:02.000Z',
};
// The live attempt mid-fix: its worker ran `mark start`, so the watcher bound its id.
const runningCurrentAttempt = {
  attemptId: CURRENT_ATTEMPT,
  status: 'running',
  timestamp: '2026-11-01T17:01:20.703Z',
};
let fixSignal: Record<string, string> = finishedCurrentAttempt;
let enteredWait = () => {};
let onWatch = () => {};
const reReviewLoops: number[] = [];
let reReviewIssues: ReviewIssue[] = [];
let paneCommand = 'scripted-runner';
let tmuxTimeouts: RegExp | undefined;
let reviewDiffStat: string | undefined;
let fixDelta:
  | Awaited<ReturnType<typeof import('./snapshots.js').captureFixDeltaSnapshot>>
  | undefined;
let signalRemovals = 0;
let signalReads = 0;
const tmuxInput: string[] = [];
let onRespawn = (_command: string) => {};
let checklistRestores = 0;
let stagedLaunch = '';
let relaunchEnvironment: RawProjectJson['command_env'];
let relaunchCommand: string | undefined;
let rawRelaunchCommand = '';
let relaunchProbe: ((command: string) => string) | undefined;
let relaunchPaneId: string | undefined;
let paneIdMisses = 0;
mock.module('../core/tmux-launch-script.js', {
  namedExports: {
    resolveRemoteLaunchCommand: async (_vars: unknown, command: string) => command,
    writeTmuxLaunchScript: async (_vars: unknown, _target: string, command: string) => {
      stagedLaunch = command;
      return "bash '/tmp/synthetic-review-launch.sh'";
    },
  },
});

const config = await import('../core/config.js');
mock.module('../core/config.js', {
  namedExports: {
    ...config,
    loadSlotVars: async () => vars,
    loadProjectVars: async () => ({
      projectJson: { command_env: relaunchEnvironment, review: { enabled: true, max_retries: 2 } },
    }),
  },
});
const execution = await import('../core/exec.js');
mock.module('../core/exec.js', {
  namedExports: {
    ...execution,
    execOnSlot: async (_vars: unknown, command: string) => {
      if (/send-keys|paste-buffer|respawn-window/u.test(command)) tmuxInput.push(command);
      if (command.includes('respawn-window')) {
        // What the replaced worker wrote up to here, then what the respawned command runs.
        onRespawn(stagedLaunch);
        if (/rm -f [^&]*REVIEW-FIX-SIGNAL/u.test(stagedLaunch)) {
          signalRemovals += 1;
          fixSignal = {};
        }
      }
      if (command.includes('review-diff-stat.json'))
        return { exitCode: reviewDiffStat ? 0 : 1, stderr: '', stdout: reviewDiffStat ?? '' };
      // The launch acknowledgement's read leads with the file's mtime.
      if (command.includes('REVIEW-FIX-SIGNAL.json')) {
        signalReads += 1;
        return {
          exitCode: 0,
          stderr: '',
          stdout: `${command.includes('stat -') ? '1\n' : ''}${JSON.stringify(fixSignal)}`,
        };
      }
      if (command.includes('REVIEW-FIX.md'))
        return {
          exitCode: 0,
          stderr: '',
          stdout: '## Findings\n\n- **a.ts:1** — fix the finding\n- **b.ts:2** — fix the other\n',
        };
      if (relaunchPaneId && command.includes("-F '#{pane_id}'")) {
        if (paneIdMisses > 0) {
          paneIdMisses -= 1;
          return { exitCode: 1, stderr: 'lost connection', stdout: '' };
        }
        return { exitCode: 0, stderr: '', stdout: `${relaunchPaneId}\n` };
      }
      if (tmuxTimeouts?.test(command)) return { exitCode: 124, stderr: '', stdout: '' };
      if (command.includes('tmux')) return { exitCode: 0, stderr: '', stdout: `${paneCommand}\n` };
      throw new Error(`Unexpected recovery fixture command: ${command}`);
    },
  },
});
const templates = await import('./templates.js');
mock.module('./templates.js', {
  namedExports: {
    ...templates,
    getReviewConfig: async () => ({ enabled: true, max_retries: 2 }),
    resolveWorkerTaskDir: async () => 'tasks/review',
  },
});
const capabilities = await import('../run-engine/declared-capabilities.js');
mock.module('../run-engine/declared-capabilities.js', {
  namedExports: { ...capabilities, prepareRetainedRunCapabilities: async () => {} },
});
const checklist = await import('../tasks/checklist-target.js');
mock.module('../tasks/checklist-target.js', {
  namedExports: {
    ...checklist,
    syncChecklistTargetForRole: async () => {},
    restoreWorkerChecklistTargetFromSlot: async () => {
      checklistRestores += 1;
    },
  },
});
const native = await import('./native-fix.js');
const tokenlessDelivery: typeof native.deliverNativeFix = async () => ({ status: 'deferred' });
mock.module('./native-fix.js', {
  namedExports: {
    ...native,
    deliverNativeFix: tokenlessDelivery,
    nativeFixTurnIsActive: async (_runId: string, command: string) => command === 'owned-command',
  },
});
const progress = await import('./progress.js');
mock.module('./progress.js', {
  namedExports: {
    ...progress,
    startProgressWatcher: () => {
      enteredWait();
      return { stop: async () => {}, ready: Promise.resolve() };
    },
  },
});
const REVIEWED_SNAPSHOT = {
  source: 'local-git',
  baseRef: 'main',
  baseSha: 'b'.repeat(40),
  headRef: 'feat/x',
  headSha: 'c'.repeat(40),
  diffHash: 'd'.repeat(64),
  diffStat: { files: 2, additions: 12, deletions: 0 },
  capturedAt: '2026-11-01T16:58:00.000Z',
  diffPath: 'artifacts/pipeline-review-loop-1/review.diff',
} as const;
const REVIEWED_SNAPSHOT_AFTER_FIX = { ...REVIEWED_SNAPSHOT, headSha: 'e'.repeat(40) };
const snapshots = await import('./snapshots.js');
mock.module('./snapshots.js', {
  namedExports: {
    ...snapshots,
    // No local-git delta: the gateway cannot accept the fix itself, so it must re-review.
    captureFixDeltaSnapshot: async () =>
      fixDelta ?? {
        snapshot: snapshots.unavailableReviewSnapshot('fixture has no checkout'),
        artifactPaths: [],
      },
    captureCurrentReviewSnapshot: async () => ({
      snapshot: REVIEWED_SNAPSHOT_AFTER_FIX,
      artifactPaths: [],
    }),
  },
});
const reviewer = await import('./native-review-agent.js');
mock.module('./native-review-agent.js', {
  namedExports: {
    ...reviewer,
    runNativeReviewAgent: async (input: { loopNumber: number }) => {
      reReviewLoops.push(input.loopNumber);
      return { verdict: reReviewIssues.length ? 'issues' : 'pass', issues: reReviewIssues };
    },
  },
});
const watcher = await import('../tasks/watcher.js');
mock.module('../tasks/watcher.js', {
  namedExports: { ...watcher, watchContext: async () => onWatch() },
});
const preflight = await import('../run-engine/worker-launch-preflight.js');
mock.module('../run-engine/worker-launch-preflight.js', {
  namedExports: {
    ...preflight,
    admitWorkerLaunch: async (input: { wrapCommand?: (command: string) => string }) => {
      relaunchProbe = input.wrapCommand;
      return async () => {};
    },
  },
});
const originalTmux = await import('../core/tmux.js');
mock.module('../core/tmux.js', {
  namedExports: {
    ...originalTmux,
    respawnTmuxWindowWithCommand: async (
      ...args: Parameters<typeof originalTmux.respawnTmuxWindowWithCommand>
    ) => {
      if (relaunchCommand !== undefined) {
        rawRelaunchCommand = args[2];
        await args[3]?.beforeRespawn?.();
        return;
      }
      return originalTmux.respawnTmuxWindowWithCommand(...args);
    },
  },
});
const launchCommands = await import('../runners/launch-command.js');
mock.module('../runners/launch-command.js', {
  namedExports: {
    ...launchCommands,
    buildLaunchCommand: (...args: Parameters<typeof launchCommands.buildLaunchCommand>) =>
      relaunchCommand ?? launchCommands.buildLaunchCommand(...args),
  },
});
const nodeSupport = await import('../node-support/ensure.js');
mock.module('../node-support/ensure.js', {
  namedExports: { ...nodeSupport, ensureNodeSupportBundle: async () => null },
});
const { createRun, getRun, updateRun } = await import('../runs/store.js');
const { rewriteStatusFile } = await import('../core/state.js');
const { deleteTestRunIfPresent } = await import('../run-engine/test-fixtures.js');
const { recoverActiveRuns } = await import('../run-engine/recovery.js');
const { withStepDrainAdmission } = await import('../run-engine/drain-admission.js');
const { gatewayDrainStatus } = await import('../core/gateway-drain.js');
const { runPause, runResumeTransitionLocked } = await import('../methods/run/lifecycle-control.js');
const { runPauseRefusal } = await import('../run-lifecycle/step-status.js');
// The native and capability readers can preload the facade before their mocks exist.
const { reloadReviewOrchestratorForTest } = await import('./orchestrator-reload.test-support.js');
const {
  executeReview,
  relaunchWorkerForFix,
  resumeReviewFixPromptDelivery,
  ReviewFixDeliveryError,
} = await reloadReviewOrchestratorForTest('restart-fix-signal');

async function flush() {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** The F299 run at the reload: REVIEW running its fix round, the output review still open. */
async function reviewFixRunAtReload(
  t: TestContext,
  transport: 'tmux' | 'native',
  runner: 'claude' | 'pi' | 'scripted' = 'claude',
): Promise<Run> {
  fixSignal = finishedCurrentAttempt;
  reReviewLoops.length = 0;
  reReviewIssues = [];
  tmuxInput.length = 0;
  tmuxTimeouts = undefined;
  reviewDiffStat = undefined;
  fixDelta = undefined;
  signalRemovals = 0;
  checklistRestores = 0;
  const priorOwner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'restart-fixture-owner';
  const run = createRun(
    {
      flowType: 'dev',
      mode: 'validation',
      project: vars.projectName,
      ticketOrPr: 'TAT-4033',
      runner,
      ...(runner === 'scripted'
        ? { scripted: { mode: 'scenario' as const, scenario: 'success' as const } }
        : {}),
      slotId: vars.slotId,
      transport,
    },
    { nativeOwnerPrincipalId: 'restart-fixture-owner' },
  );
  const slotRow = (remove = false) =>
    rewriteStatusFile((state) => ({
      ...state,
      slots: [
        ...(state?.slots ?? []).filter((slot) => slot.slot !== vars.slotId),
        ...(remove ? [] : [{ slot: vars.slotId, current_run_id: run.id }]),
      ],
    }));
  await slotRow();
  t.after(async () => {
    t.mock.timers.reset();
    if (priorOwner === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
    else process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = priorOwner;
    await slotRow(true);
    await deleteTestRunIfPresent(run.id);
  });
  const reviewAt = FLOW_STEPS.dev.indexOf('review');
  updateRun(run.id, {
    status: 'reconciling',
    taskFile: '/fixture/tasks/review/TASK.md',
    steps: FLOW_STEPS.dev.map((name, index) =>
      index < reviewAt
        ? { name, status: 'done' }
        : index === reviewAt
          ? { name, status: 'running', detail: 'Fix: 2/6 steps' }
          : { name, status: 'pending' },
    ),
    decisions: [
      {
        id: 'output-review',
        type: 'engine_output_review',
        title: 'Review run output',
        description: 'The worker has produced a report.',
        actions: [
          { id: 'close-run', label: 'Close run', style: 'primary' },
          { id: 'mark-reviewed', label: 'Mark reviewed', style: 'secondary' },
        ],
        createdAt: '2026-11-01T16:57:41.383Z',
        payload: {
          kind: 'output-review',
          manifestDigest: 'c48b8d31b9e0400d7557081d8579add00baee95bd40b49edd88dfb4d2aaa8f41',
          reportPath: 'artifacts/pr-description.md',
        },
      },
    ],
    agentContexts: [
      {
        id: 'review-fix',
        role: 'review-fix',
        label: 'Review fix',
        status: 'working',
        runId: run.id,
        slotId: vars.slotId,
        runner,
        model: run.metrics.model,
        target: {
          session: vars.slotId,
          window: 'dev',
          pane: null,
          target: `${vars.slotId}:dev`,
        },
        ...(transport === 'native' ? { nativeCommandId: 'owned-command' } : {}),
        taskFile: 'tasks/review/REVIEW-FIX.md',
        signalFile: 'tasks/review/REVIEW-FIX-SIGNAL.json',
        signalAttemptId: CURRENT_ATTEMPT,
        attemptStartedAt: '2026-11-01T17:01:20.703Z',
        promptDeliveryStartedAt: '2026-11-01T17:01:11.352Z',
        artifactScope: null,
      },
    ],
  });
  return getRun(run.id)!;
}

/**
 * Startup recovery as the gateway wires it, with the engine's REVIEW re-entry standing in
 * for `startRun`. Every collaborator a resumed fix wait must not reach fails the test.
 */
function restartRecovery(run: Run, reEnterReview: (runId: string) => void) {
  const refuse = (name: string) => (): never => assert.fail(`restart recovery called ${name}`);
  const deps: RunRecoveryCollaborators = {
    listRuns: () => ({ runs: [getRun(run.id)!] }),
    loadFleetStatus: async () => ({
      slots: [{ slot: vars.slotId, lifecycle: 'busy', agent: 'working' }],
    }),
    isTerminalTeardownInFlight: () => false,
    readSlotField: refuse('readSlotField'),
    getRun,
    updateRun: (runId, fields) => {
      updateRun(runId, fields);
    },
    startRun: async (runId) => reEnterReview(runId),
    stopRunOwnedWorkers: refuse('stopRunOwnedWorkers'),
    updateRunStep: refuse('updateRunStep'),
    broadcast: refuse('broadcast'),
    reconcileRunAgentRuntime: refuse('reconcileRunAgentRuntime'),
    copyWorkerArtifacts: refuse('copyWorkerArtifacts'),
    readReviewArtifacts: refuse('readReviewArtifacts'),
    loadProjectVarsOrNull: refuse('loadProjectVarsOrNull'),
    retainedRunArtifactManifest: refuse('retainedRunArtifactManifest'),
    readTaskArtifactText: refuse('readTaskArtifactText'),
    setPrHealthOverlay: refuse('setPrHealthOverlay'),
    buildCIWatchChainedRunParams: refuse('buildCIWatchChainedRunParams'),
    createRun: refuse('createRun'),
    applyChainedRunEngineFlags: refuse('applyChainedRunEngineFlags'),
    reconstructStepOutputs: refuse('reconstructStepOutputs'),
    loadSlotVars: refuse('loadSlotVars'),
    getProjectFieldRaw: refuse('getProjectFieldRaw'),
    expandTemplate: refuse('expandTemplate'),
    clearStalePrepareProcess: refuse('clearStalePrepareProcess'),
    expandHook: refuse('expandHook'),
    execOnSlot: refuse('execOnSlot'),
    getProjectField: refuse('getProjectField'),
    setRunFlags: refuse('setRunFlags'),
    resetSlot: refuse('resetSlot'),
    retryOccupiedRunSlot: refuse('retryOccupiedRunSlot'),
    resumeInterruptedRecovery: refuse('resumeInterruptedRecovery'),
    resetSlotIf: refuse('resetSlotIf'),
    updateSlotStatusIf: refuse('updateSlotStatusIf'),
    quarantineLeakedRun: refuse('quarantineLeakedRun'),
    resumeStaleReceiptHold: refuse('resumeStaleReceiptHold'),
    rearmHandoffAutoRecovery: refuse('rearmHandoffAutoRecovery'),
    rearmPublicationReviewRecovery: refuse('rearmPublicationReviewRecovery'),
    recoverInflightPublicationReviews: refuse('recoverInflightPublicationReviews'),
    replayHumanGate: refuse('replayHumanGate'),
    resumeHeldPublicationGate: refuse('resumeHeldPublicationGate'),
  };
  return recoverActiveRuns(deps);
}

function fixContext(runId: string) {
  return getRun(runId)?.agentContexts?.find((context) => context.id === 'review-fix');
}

test('restart adopts the finished fix of the live attempt past an open output review, then re-reviews', async (t) => {
  const run = await reviewFixRunAtReload(t, 'tmux');
  let reviewing: ReturnType<typeof executeReview> | undefined;

  await restartRecovery(run, (runId) => {
    reviewing = executeReview(runId, vars.slotId, { validationDepth: 'static-code' });
  });

  assert.ok(reviewing, 'recovery re-entered the review step instead of re-presenting');
  const result = await reviewing;
  assert.deepEqual(reReviewLoops, [2], 'the adopted fix goes to its re-review');
  assert.equal(result.verdict, 'pass');
  assert.equal(fixContext(run.id)?.status, 'complete');
  assert.equal(fixContext(run.id)?.signalAttemptId, CURRENT_ATTEMPT);
  assert.equal(
    getRun(run.id)?.decisions.find((decision) => decision.id === 'output-review')?.resolvedAt,
    undefined,
    'the output review stays open for the operator',
  );
});

test('a paused review-fix wait resumes into review and consumes the retained fix signal', async (t) => {
  // TAT-5046 cc6b3916: pause landed while the review step waited on the worker's fix.
  const run = await reviewFixRunAtReload(t, 'tmux');
  updateRun(run.id, { status: 'fixing' });
  assert.equal((await runPause({ runId: run.id }, () => {})).run.status, 'paused');

  let reviewing: ReturnType<typeof executeReview> | undefined;
  const refuse = (name: string) => (): never => assert.fail(`resume called ${name}`);
  const ack = await runResumeTransitionLocked(
    { runId: run.id },
    () => {},
    {},
    {
      prepareIdleDevServers: async () => {},
      nudgeMonitor: refuse('nudgeMonitor'),
      replayGate: refuse('replayGate'),
      // The engine's REVIEW re-entry, as restart recovery's startRun runs it.
      redrive: async (runId, generation) => {
        reviewing = executeReview(runId, vars.slotId, { validationDepth: 'static-code' });
        return {
          runId,
          generation,
          stepName: 'review',
          status: getRun(runId)!.status,
          acknowledgedAt: new Date().toISOString(),
        };
      },
    },
  );
  assert.equal(ack.status, 'reviewing');
  assert.ok(ack.generation > ack.previousGeneration, 'resume takes ownership from the old loop');
  assert.ok(reviewing, 'resume re-entered the review step');
  assert.equal((await reviewing).verdict, 'pass');
  assert.deepEqual(reReviewLoops, [2], 'the retained fix goes to its re-review');
  assert.equal(fixContext(run.id)?.status, 'complete');
  assert.equal(fixContext(run.id)?.signalAttemptId, CURRENT_ATTEMPT);
  // A fix status with no running review step has no wait to resume into.
  assert.match(
    runPauseRefusal({ status: 'fixing', steps: [{ name: 'review', status: 'done' }] }) ?? '',
    /fixing without a running review step/,
  );
});

test('restart resumes the live fix wait and never adopts a signal from an earlier attempt', async (t) => {
  const run = await reviewFixRunAtReload(t, 'native');
  fixSignal = finishedEarlierAttempt;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-11-01T17:26:42Z') });
  const waiting = new Promise<void>((resolve) => {
    enteredWait = resolve;
  });
  let reviewing: ReturnType<typeof executeReview> | undefined;

  await restartRecovery(run, (runId) => {
    reviewing = executeReview(runId, vars.slotId, { validationDepth: 'static-code' });
  });

  assert.ok(reviewing, 'recovery re-entered the review step instead of re-presenting');
  await Promise.race([
    waiting,
    reviewing.then(() => {
      throw new Error('Recovery returned before entering its fix wait');
    }),
  ]);
  // The wait arms after its run record is on disk; tick until it has read the old signal.
  const readsBeforeWait = signalReads;
  await until(() => signalReads > readsBeforeWait, 2000, t);
  await flush();
  assert.deepEqual(reReviewLoops, [], 'a signal from an earlier attempt is not this fix');
  assert.equal(fixContext(run.id)?.status, 'working');
  assert.equal(fixContext(run.id)?.signalAttemptId, CURRENT_ATTEMPT);
  assert.equal(getRun(run.id)?.status, 'fixing');

  // The worker finishes the live attempt while recovery waits.
  fixSignal = finishedCurrentAttempt;
  await settled(t, reviewing);
  const result = await reviewing;
  assert.deepEqual(reReviewLoops, [2]);
  assert.equal(result.verdict, 'pass');
  assert.equal(fixContext(run.id)?.status, 'complete');
  assert.equal(fixContext(run.id)?.signalAttemptId, CURRENT_ATTEMPT);
});

/** Runs real I/O under mocked timers until `done`; a stuck recovery fails instead of timing out. */
async function until(done: () => boolean, tickMs = 0, t?: TestContext) {
  const deadline = performance.now() + 2000;
  while (!done() && performance.now() < deadline) {
    if (tickMs) t?.mock.timers.tick(tickMs);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Settles a recovered review step under mocked timers, to its result or its error. */
async function settled(t: TestContext, reviewing: ReturnType<typeof executeReview>) {
  let done = false;
  const outcome = reviewing.then(
    (result) => {
      done = true;
      return result;
    },
    (error: unknown) => {
      done = true;
      return error;
    },
  );
  await until(() => done, 5000, t);
  assert.equal(done, true, 'recovery neither returned nor failed');
  return outcome;
}

const WORKER_PANE = { scripted: 'scripted-runner', claude: 'claude' } as const;

for (const runner of ['scripted', 'claude'] as const)
  test(`restart leaves a ${runner} worker mid-fix waiting for its signal, then re-reviews`, async (t) => {
    const run = await reviewFixRunAtReload(t, 'tmux', runner);
    fixSignal = runningCurrentAttempt;
    paneCommand = WORKER_PANE[runner];
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-11-01T17:26:42Z') });
    let waiting = false;
    enteredWait = () => {
      waiting = true;
    };
    let reviewing: ReturnType<typeof executeReview> | undefined;

    await restartRecovery(run, (runId) => {
      reviewing = executeReview(runId, vars.slotId, { validationDepth: 'static-code' });
    });
    assert.ok(reviewing, 'recovery re-entered the review step');
    let returned = false;
    void reviewing.finally(() => {
      returned = true;
    });
    await until(() => waiting || returned);
    assert.equal(returned, false, 'recovery returned instead of waiting for the fix signal');
    assert.equal(waiting, true);
    assert.deepEqual(tmuxInput, [], 'the worker holds its prompt: nothing is sent or relaunched');
    assert.equal(fixContext(run.id)?.status, 'working');

    // The worker finishes while recovery waits.
    fixSignal = finishedCurrentAttempt;
    await until(() => returned, 2000, t);
    const result = await reviewing;
    assert.deepEqual(reReviewLoops, [2]);
    assert.equal(result.verdict, 'pass');
    assert.equal(result.fixDeliveryFailure, undefined);
    assert.equal(fixContext(run.id)?.status, 'complete');
  });

test('a fix wait recovered after one restart leaves the next drain clear too', async (t) => {
  const run = await reviewFixRunAtReload(t, 'tmux', 'claude');
  const [context] = getRun(run.id)!.agentContexts!;
  updateRun(run.id, {
    agentContexts: [
      {
        ...context!,
        promptAcceptance: {
          runner: 'claude',
          deliveryStartedAt: context!.promptDeliveryStartedAt!,
          turnToken: 'accepted-turn',
          observedAt: 0,
          sessionId: 'session',
          sessionPath: '/session',
        },
      },
    ],
  });
  fixSignal = runningCurrentAttempt;
  paneCommand = WORKER_PANE.claude;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-11-01T17:26:42Z') });
  let waiting = false;
  enteredWait = () => {
    waiting = true;
  };
  let settledReview = false;
  const reviewing = withStepDrainAdmission(
    run.id,
    'review',
    0,
    () => {},
    undefined,
    () => executeReview(run.id, vars.slotId, { validationDepth: 'static-code' }),
  ).finally(() => {
    settledReview = true;
  });
  await until(() => waiting || settledReview);
  // It leaves the census once its run record is on disk.
  await until(() => gatewayDrainStatus().blocking.length === 0 || settledReview);
  assert.equal(settledReview, false);
  assert.deepEqual(gatewayDrainStatus().blocking, []);

  fixSignal = finishedCurrentAttempt;
  await until(() => settledReview, 2000, t);
  assert.equal((await reviewing)?.verdict, 'pass');
  assert.deepEqual(reReviewLoops, [2]);
});

// `watchContext` is a no-op here, as a remote watch is for a file written before it was armed.
for (const [name, bound] of [
  ['first start', undefined],
  ['reopened attempt', 'an-older-attempt'],
] as const)
  test(`a ${name} the worker marked while the gateway was down still completes its fix`, async (t) => {
    const run = await reviewFixRunAtReload(t, 'tmux', 'claude');
    const [context] = getRun(run.id)!.agentContexts!;
    updateRun(run.id, {
      agentContexts: [
        { ...context!, signalAttemptId: bound, attemptStartedAt: '2026-11-01T17:01:11.352Z' },
      ],
    });
    fixSignal = runningCurrentAttempt;
    paneCommand = WORKER_PANE.claude;
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-11-01T17:26:42Z') });
    let waiting = false;
    enteredWait = () => {
      waiting = true;
    };
    let returned = false;
    const reviewing = executeReview(run.id, vars.slotId, {
      validationDepth: 'static-code',
    }).finally(() => {
      returned = true;
    });
    await until(() => waiting || returned);
    assert.equal(returned, false);
    assert.equal(fixContext(run.id)?.signalAttemptId, CURRENT_ATTEMPT);

    fixSignal = finishedCurrentAttempt;
    await until(() => returned, 2000, t);
    assert.equal(returned, true, 'the completion of the running attempt was refused');
    assert.equal((await reviewing).verdict, 'pass');
    assert.deepEqual(reReviewLoops, [2]);
    assert.deepEqual(tmuxInput, [], 'nothing is sent again');
  });

test('a fix that finishes while recovery arms its watch ends the wait', async (t) => {
  const run = await reviewFixRunAtReload(t, 'tmux', 'claude');
  const [context] = getRun(run.id)!.agentContexts!;
  updateRun(run.id, { agentContexts: [{ ...context!, signalAttemptId: undefined }] });
  fixSignal = finishedEarlierAttempt;
  onWatch = () => {
    fixSignal = finishedCurrentAttempt;
  };
  t.after(() => {
    onWatch = () => {};
    enteredWait = () => {};
  });
  enteredWait = () => assert.fail('nothing is left to wait for');
  const result = await executeReview(run.id, vars.slotId, { validationDepth: 'static-code' });
  assert.equal(result.verdict, 'pass');
  assert.deepEqual(reReviewLoops, [2]);
  assert.equal(fixContext(run.id)?.signalAttemptId, CURRENT_ATTEMPT);
});

test('a last automatic fix that never answers after a restart says its findings were sent', async (t) => {
  const run = await reviewFixRunAtReload(t, 'tmux', 'claude');
  updateRun(run.id, {
    engineState: {
      ...run.engineState,
      reviewFixAttempt: 2,
      reviewFixRetry: { attempt: 2, retryCount: 2 },
    },
  });
  fixSignal = runningCurrentAttempt;
  paneCommand = WORKER_PANE.claude;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-11-01T17:26:42Z') });
  let returned = false;
  const reviewing = executeReview(run.id, vars.slotId, { validationDepth: 'static-code' }).finally(
    () => {
      returned = true;
    },
  );
  await until(() => returned, 60_000, t);
  assert.equal(returned, true, 'the wait never gave up');
  const result = await reviewing;
  assert.equal(result.verdict, 'issues');
  assert.equal(result.retryCount, 2);
  assert.equal(result.feedbackSent, true);
  assert.equal(fixContext(run.id)?.status, 'failed');
  assert.deepEqual(reReviewLoops, []);
  assert.deepEqual(tmuxInput, [], 'no third fix is sent');
});

test('a restart during the last automatic fix never grants another one', async (t) => {
  const run = await reviewFixRunAtReload(t, 'tmux');
  updateRun(run.id, {
    engineState: {
      ...run.engineState,
      reviewFixAttempt: 2,
      reviewFixRetry: { attempt: 2, retryCount: 2 },
    },
  });
  reReviewIssues = [{ file: 'a.ts', line: 1, description: 'Still wrong', severity: 'major' }];
  const result = await executeReview(run.id, vars.slotId, { validationDepth: 'static-code' });
  assert.equal(result.verdict, 'issues');
  assert.equal(result.retryCount, 2, 'both passes stay charged');
  assert.equal(reReviewLoops.length, 1);
  assert.deepEqual(tmuxInput, [], 'no third fix is sent');
});

for (const runner of ['scripted', 'claude'] as const)
  test(`a recorded ${runner} send nothing confirms fails REVIEW for the card, with the worker and its checklist kept`, async (t) => {
    const run = await reviewFixRunAtReload(t, 'tmux', runner);
    // The earlier round's signal, and an id the watcher bound from it: neither is this send's.
    fixSignal = { status: 'running', attemptId: 'earlier', timestamp: '2026-11-01T17:01:00.000Z' };
    paneCommand = WORKER_PANE[runner];
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-11-01T17:26:42Z') });
    let reviewing: ReturnType<typeof executeReview> | undefined;

    await restartRecovery(run, (runId) => {
      reviewing = executeReview(runId, vars.slotId, { validationDepth: 'static-code' });
    });
    assert.ok(reviewing, 'recovery re-entered the review step');
    const failure = await settled(t, reviewing);
    // `reconciling` has no client exit: only this error reaches the engine's card.
    assert.ok(
      failure instanceof ReviewFixDeliveryError,
      `expected a step error, got ${JSON.stringify(failure)}`,
    );
    assert.deepEqual(tmuxInput, [], 'nothing is sent while delivery is uncertain');
    assert.equal(fixContext(run.id)?.status, 'working');
    assert.equal(checklistRestores, 0, 'the worker may be executing: its mark helper stays put');
  });

for (const [read, timedOut] of [
  ['session', /has-session|new-session/u],
  ['pane command', /display-message/u],
] as const)
  test(`a timed-out ${read} read is not a gone worker: nothing is sent or relaunched`, async (t) => {
    const run = await reviewFixRunAtReload(t, 'tmux', 'claude');
    fixSignal = { status: 'running', attemptId: 'earlier', timestamp: '2026-11-01T17:01:00.000Z' };
    tmuxTimeouts = timedOut;
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-11-01T17:26:42Z') });
    let reviewing: ReturnType<typeof executeReview> | undefined;

    await restartRecovery(run, (runId) => {
      reviewing = executeReview(runId, vars.slotId, { validationDepth: 'static-code' });
    });
    assert.ok(reviewing, 'recovery re-entered the review step');
    assert.ok((await settled(t, reviewing)) instanceof Error);
    assert.deepEqual(tmuxInput, []);
    assert.equal(fixContext(run.id)?.status, 'working');
    assert.equal(checklistRestores, 0, 'the worker may be executing: its mark helper stays put');
  });

test('recovery does not wait for a fix round it re-entered, so other runs recover meanwhile', async (t) => {
  const run = await reviewFixRunAtReload(t, 'tmux', 'scripted');
  let recovered = false;
  void restartRecovery(run, () => new Promise(() => {})).then(() => {
    recovered = true;
  });
  await until(() => recovered);
  assert.equal(recovered, true, 'the recovery loop awaited the re-entered step');
});

/** The fix context plus the primary worker a relaunch replaces. */
function withPrimaryWorker(runId: string, fix: Partial<AgentContext> = {}) {
  const [context] = getRun(runId)!.agentContexts!;
  updateRun(runId, {
    agentContexts: [
      { ...context!, id: 'dev', role: 'dev' },
      { ...context!, ...fix },
    ],
  });
}

// REVIEW-FIX.md bullets carry no severity, so a recovered small fix cannot show its
// findings were all minor or nit and gets a real re-review.
test('a small fix recovered after a restart without retained severities gets a real re-review', async (t) => {
  const run = await reviewFixRunAtReload(t, 'tmux', 'scripted');
  reviewDiffStat = JSON.stringify(REVIEWED_SNAPSHOT);
  fixDelta = {
    snapshot: {
      source: 'local-git',
      baseSha: REVIEWED_SNAPSHOT.baseSha,
      headSha: REVIEWED_SNAPSHOT_AFTER_FIX.headSha,
      fixBaseSha: REVIEWED_SNAPSHOT.headSha,
      fixHeadSha: REVIEWED_SNAPSHOT_AFTER_FIX.headSha,
      diffPath: 'artifacts/pipeline-review-loop-2/fix-delta.diff',
      diffHash: 'f'.repeat(64),
      diffStat: { files: 1, additions: 0, deletions: 6 },
      capturedAt: '2026-11-01T17:31:27.000Z',
    },
    artifactPaths: [],
    sourceLinesChanged: 6,
  };
  let reviewing: ReturnType<typeof executeReview> | undefined;

  await restartRecovery(run, (runId) => {
    reviewing = executeReview(runId, vars.slotId, { validationDepth: 'static-code' });
  });
  assert.ok(reviewing, 'recovery re-entered the review step');
  const result = await reviewing;
  assert.equal(reReviewLoops.length, 1, 'a reviewer checks the recovered fix');
  assert.equal(result.verdict, 'pass');
});

for (const runner of ['scripted', 'pi'] as const)
  test(`the operator's Replay that again finds no proof relaunches a ${runner} worker once`, async (t) => {
    const run = await reviewFixRunAtReload(t, 'tmux', runner);
    withPrimaryWorker(run.id);
    fixSignal = { status: 'running', attemptId: 'earlier', timestamp: '2026-11-01T17:01:00.000Z' };
    paneCommand = runner === 'pi' ? 'pi-coding-agent' : 'scripted-runner';
    const sentAt = fixContext(run.id)?.promptDeliveryStartedAt;
    updateRun(run.id, {
      recoveryAttempts: [
        {
          id: 'card-replay',
          attempt: 1,
          stepName: 'review',
          startedAt: '2026-11-01T17:26:00.000Z',
          status: 'started',
          triggeredBy: 'operator',
        },
      ],
    });
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-11-01T17:26:42Z') });

    const failure = await settled(
      t,
      executeReview(run.id, vars.slotId, { validationDepth: 'static-code' }),
    );
    assert.equal(
      tmuxInput.filter((command) => command.includes('respawn-window')).length,
      1,
      'one relaunch: it hands over the prompt, so nothing replaces it again',
    );
    assert.notEqual(fixContext(run.id)?.promptDeliveryStartedAt, sentAt, 'a new send is recorded');
    assert.ok(
      failure instanceof ReviewFixDeliveryError,
      `the new send has no proof yet, and no Replay answered it: ${JSON.stringify(failure)}`,
    );
  });

test('the replaced worker signal cannot confirm a relaunch, however late and whatever its clock', async (t) => {
  const run = await reviewFixRunAtReload(t, 'tmux', 'pi');
  paneCommand = 'pi-coding-agent';
  withPrimaryWorker(run.id);
  fixSignal = { status: 'running', attemptId: 'earlier', timestamp: '2026-11-01T17:01:20.703Z' };
  onRespawn = () => {
    // Its last mark, right up to the respawn that stops it, on a clock far ahead of the gateway's.
    fixSignal = { status: 'running', attemptId: 'earlier', timestamp: '2099-01-01T00:00:00.000Z' };
  };
  t.after(() => {
    onRespawn = () => {};
  });

  assert.equal(await relaunchWorkerForFix(vars, 'pi', 'local/model', run.id), true);
  assert.equal(signalRemovals, 1, 'the respawned command removes it before it launches the worker');
  const delivery = await resumeReviewFixPromptDelivery(vars, run.id, fixContext(run.id)!);
  assert.equal(delivery.status, 'deferred', 'nothing shows this worker holds its prompt');
});

test('a post-launch relaunch clears the boundary even if the old worker moved its attempt meanwhile', async (t) => {
  const run = await reviewFixRunAtReload(t, 'tmux', 'claude');
  fixSignal = runningCurrentAttempt;
  paneCommand = 'claude';
  withPrimaryWorker(run.id);
  onRespawn = () => {
    // The old worker's mark start rewrites attemptStartedAt.
    updateRun(run.id, {
      agentContexts: getRun(run.id)!.agentContexts?.map((context) =>
        context.id === 'review-fix'
          ? { ...context, attemptStartedAt: '2026-11-01T17:02:00.000Z' }
          : context,
      ),
    });
  };
  t.after(() => {
    onRespawn = () => {};
  });

  assert.equal(await relaunchWorkerForFix(vars, 'claude', 'sonnet', run.id), true);
  assert.equal(fixContext(run.id)?.promptDeliveryStartedAt, undefined);
});

for (const [ended, signal] of [
  ['complete', { status: 'complete', timestamp: '2026-11-01T17:01:30.000Z' }],
  ['blocked', { status: 'blocked', reason: 'stuck', timestamp: '2026-11-01T17:01:30.000Z' }],
  ['failed', { status: 'failed', reason: 'broke', timestamp: '2026-11-01T17:01:30.000Z' }],
] as const)
  test(`a relaunch before a new round keeps the ${ended} round signal the next send reads`, async (t) => {
    const run = await reviewFixRunAtReload(t, 'tmux', 'pi');
    paneCommand = 'pi-coding-agent';
    withPrimaryWorker(run.id, { status: ended, promptDeliveryStartedAt: undefined });
    fixSignal = signal;

    assert.equal(await relaunchWorkerForFix(vars, 'pi', 'local/model', run.id), true);
    assert.equal(signalRemovals, 0, 'without it a Pi or Cursor replacement holds for 15 minutes');
    assert.equal(
      fixContext(run.id)?.promptDeliveryStartedAt,
      undefined,
      'it sends this round nothing',
    );
  });

test('a relaunch before a new round of a finished one whose signal is gone sends it nothing', async (t) => {
  const run = await reviewFixRunAtReload(t, 'tmux', 'pi');
  paneCommand = 'pi-coding-agent';
  withPrimaryWorker(run.id, { status: 'complete', promptDeliveryStartedAt: undefined });
  fixSignal = {};

  assert.equal(await relaunchWorkerForFix(vars, 'pi', 'local/model', run.id), true);
  assert.equal(fixContext(run.id)?.promptDeliveryStartedAt, undefined);
});

test('a launch that carries the prompt records its delivery before the respawn', async (t) => {
  const run = await reviewFixRunAtReload(t, 'tmux', 'pi');
  fixSignal = runningCurrentAttempt;
  paneCommand = 'pi-coding-agent';
  const earlier = fixContext(run.id)?.promptDeliveryStartedAt;
  withPrimaryWorker(run.id);
  let recorded: string | undefined;
  onRespawn = () => {
    recorded = fixContext(run.id)?.promptDeliveryStartedAt;
  };
  t.after(() => {
    onRespawn = () => {};
  });

  assert.equal(await relaunchWorkerForFix(vars, 'pi', 'local/model', run.id), true);
  assert.ok(recorded, 'the delivery boundary was written before the worker could hold the prompt');
  assert.notEqual(recorded, earlier, 'an earlier worker signal must not confirm this send');
});

test('a post-launch relaunch clears the boundary once the new process replaced the old', async (t) => {
  const run = await reviewFixRunAtReload(t, 'tmux', 'claude');
  fixSignal = runningCurrentAttempt;
  paneCommand = 'claude';
  withPrimaryWorker(run.id);
  let recorded: string | undefined = 'unset';
  let launch = '';
  onRespawn = (command) => {
    recorded = fixContext(run.id)?.promptDeliveryStartedAt;
    launch = command;
  };
  t.after(() => {
    onRespawn = () => {};
  });

  assert.equal(await relaunchWorkerForFix(vars, 'claude', 'sonnet', run.id), true);
  assert.equal(recorded, '2026-11-01T17:01:11.352Z', 'until then the old worker may hold it');
  assert.equal(
    fixContext(run.id)?.promptDeliveryStartedAt,
    undefined,
    'restart recovery must send this prompt, not wait for it',
  );
  assert.doesNotMatch(launch, /Farmslot fix delivery/u);
});

test('scripted review-fix relaunch reaches process proof without a settle timer', async (t) => {
  const run = await reviewFixRunAtReload(t, 'tmux', 'scripted');
  paneCommand = 'scripted-runner';
  withPrimaryWorker(run.id);
  const originalTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (...args: Parameters<typeof setTimeout>) => {
    assert.notEqual(args[1], 500, 'scripted relaunch has no terminal settle wait');
    return originalTimeout(...args);
  });
  assert.equal(await relaunchWorkerForFix(vars, 'scripted', 'scripted', run.id), true);
});

// Nightly canary `review`: the relaunched worker's contexts lost the pane id dispatch recorded.
// Once that worker finished and exited, COMPLETE could not read it idle and refused the run.
test('a review-fix relaunch records the pane it respawned on the worker and fix contexts', async (t) => {
  const run = await reviewFixRunAtReload(t, 'tmux', 'scripted');
  paneCommand = 'scripted-runner';
  withPrimaryWorker(run.id);
  fixSignal = runningCurrentAttempt;
  relaunchPaneId = '%7';
  t.after(() => {
    relaunchPaneId = undefined;
  });
  assert.equal(await relaunchWorkerForFix(vars, 'scripted', 'scripted', run.id), true);
  const contexts = getRun(run.id)!.agentContexts!;
  assert.equal(contexts.find((context) => context.role === 'dev')?.target?.paneId, '%7');
  assert.equal(fixContext(run.id)?.target?.paneId, '%7');
});

test('a pane id the first read missed is recorded once the relaunched worker is proven live', async (t) => {
  const run = await reviewFixRunAtReload(t, 'tmux', 'scripted');
  paneCommand = 'scripted-runner';
  withPrimaryWorker(run.id);
  fixSignal = runningCurrentAttempt;
  relaunchPaneId = '%7';
  paneIdMisses = 1;
  t.after(() => {
    relaunchPaneId = undefined;
    paneIdMisses = 0;
  });
  assert.equal(await relaunchWorkerForFix(vars, 'scripted', 'scripted', run.id), true);
  assert.equal(fixContext(run.id)?.target?.paneId, '%7');
});

test('a late pane id is not written over contexts a replay has taken over', async (t) => {
  const run = await reviewFixRunAtReload(t, 'tmux', 'scripted');
  paneCommand = 'scripted-runner';
  withPrimaryWorker(run.id);
  fixSignal = runningCurrentAttempt;
  relaunchPaneId = '%7';
  paneIdMisses = 1;
  // A replay advances the run's generation after the first read missed.
  onRespawn = () => {
    const engineState = getRun(run.id)!.engineState;
    updateRun(run.id, {
      engineState: { ...engineState, generation: (engineState?.generation ?? 0) + 1 },
    });
  };
  t.after(() => {
    relaunchPaneId = undefined;
    paneIdMisses = 0;
    onRespawn = () => {};
  });
  assert.equal(await relaunchWorkerForFix(vars, 'scripted', 'scripted', run.id), true);
  assert.equal(fixContext(run.id)?.target?.paneId, undefined);
});

// A relaunch for the next round must not reopen the finished pass: restart recovery would
// then credit its old signal to that round before the new findings are sent.
test('a relaunch leaves a finished fix pass settled', async (t) => {
  const run = await reviewFixRunAtReload(t, 'tmux', 'scripted');
  paneCommand = 'scripted-runner';
  withPrimaryWorker(run.id, { status: 'complete' });
  fixSignal = finishedCurrentAttempt;
  assert.equal(await relaunchWorkerForFix(vars, 'scripted', 'scripted', run.id), true);
  assert.equal(fixContext(run.id)?.status, 'complete');
});

test(
  'real review-fix runners retain the 500 ms settle capability default',
  { timeout: 5000 },
  async (t) => {
    const run = await reviewFixRunAtReload(t, 'tmux', 'pi');
    paneCommand = 'pi-coding-agent';
    withPrimaryWorker(run.id);
    const originalTimeout = globalThis.setTimeout;
    const delays: number[] = [];
    t.mock.method(globalThis, 'setTimeout', (...args: Parameters<typeof setTimeout>) => {
      if (args[1] === 500) {
        delays.push(args[1]);
        args[1] = 0;
      }
      return originalTimeout(...args);
    });
    assert.equal(await relaunchWorkerForFix(vars, 'pi', 'local/model', run.id), true);
    assert.deepEqual(delays, [500]);
  },
);

for (const site of ['probe', 'spawn'] as const) {
  test(`review-fix relaunch ${site} uses project policy to resolve partial Node`, async (t) => {
    const run = await reviewFixRunAtReload(t, 'tmux', 'pi');
    const node = partialNodeFixture(t);
    const original = { ...vars };
    t.after(() => {
      Object.assign(vars, original);
      relaunchEnvironment = undefined;
      relaunchCommand = undefined;
      rawRelaunchCommand = '';
      relaunchProbe = undefined;
    });
    vars.remoteRepo = node.repo;
    vars.repo = node.repo;
    relaunchEnvironment = node.commandEnv;
    relaunchCommand = node.command;
    paneCommand = 'pi-coding-agent';
    withPrimaryWorker(run.id);
    assert.equal(await relaunchWorkerForFix(vars, 'pi', 'local/model', run.id), true);
    assert.ok(relaunchProbe);
    const result = node.execute(
      site === 'probe' ? relaunchProbe(node.command) : rawRelaunchCommand,
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'v22.22.1');
  });
}
