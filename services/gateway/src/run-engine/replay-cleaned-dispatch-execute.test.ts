import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { verifyTaskExecutionProvenance } from '../../../../packages/agent-runtime/src/task-init/execution-provenance.js';

await import('../runtime/mock-pty.test-support.js');
const { launchedCommands, slotId, stopAtTmuxLaunch, verifiedDirs, loadRealDispatch } =
  await import('./real-dispatch.test-support.js');
const { createInitializedRun, executeDispatchStep } = await loadRealDispatch();
const { getRun, updateRun } = await import('../runs/store.js');
const { readSlotRow, updateSlotStatusIf } = await import('../core/state.js');
const { captureRunOutput } = await import('../run-completion/output.js');
const { runReplayStep } = await import('../methods/run/replay-step.js');

test(
  'real dispatchExecute restores a cleaned task dir, verifies provenance, preserves executable mark, and reaches worker launch',
  { timeout: 60_000 },
  async (t) => {
    const { run, slotTaskDir } = await createInitializedRun(t, 'RD-1');
    await rm(slotTaskDir, { recursive: true, force: true });
    assert.equal(existsSync(slotTaskDir), false);

    const beforeVerifies = verifiedDirs.length;
    const beforeLaunches = launchedCommands.length;
    const partialIO = new Map();
    await assert.rejects(
      executeDispatchStep(run.id, 0, {
        stepPartialIO: partialIO,
        blockedRunError: (message) => new Error(message),
      }),
      (error) => error === stopAtTmuxLaunch,
    );

    // Verified both after restoration and inside production dispatchExecute.
    assert.deepEqual(verifiedDirs.slice(beforeVerifies), [slotTaskDir, slotTaskDir]);
    assert.equal(launchedCommands.length, beforeLaunches + 1);
    assert.equal(partialIO.get(run.id)?.outputs?.failedPhase, 'worker-launch');
    assert.notEqual(statSync(path.join(slotTaskDir, 'mark')).mode & 0o111, 0);
    verifyTaskExecutionProvenance(slotTaskDir, null);
  },
);

test(
  'real dispatchExecute on an intact slot stays independent of an offline artifact archive',
  { timeout: 60_000 },
  async (t) => {
    const { run, gatewayTaskDir, slotTaskDir } = await createInitializedRun(t, 'RD-2');
    await captureRunOutput(run.id, false, true);
    const offlineBundle = getRun(run.id)!.artifactBundle!;
    await rm(path.join(gatewayTaskDir, 'artifacts'), { recursive: true, force: true });
    updateRun(run.id, {
      artifactBundle: { ...offlineBundle, storeId: 'offline-archive-store-missing' },
      output: undefined,
    });

    const beforeVerifies = verifiedDirs.length;
    const beforeLaunches = launchedCommands.length;
    await assert.rejects(
      executeDispatchStep(run.id, 0, {
        stepPartialIO: new Map(),
        blockedRunError: (message) => new Error(message),
      }),
      (error) => error === stopAtTmuxLaunch,
    );

    assert.deepEqual(verifiedDirs.slice(beforeVerifies), [slotTaskDir]);
    assert.equal(launchedCommands.length, beforeLaunches + 1);
  },
);

test(
  'run.replayStep re-claims a released slot, restores the cleaned task dir, verifies provenance, and reaches worker launch',
  { timeout: 60_000 },
  async (t) => {
    const { run, slotTaskDir } = await createInitializedRun(t, 'RD-3');
    // Simulate dispatch failing in before-worker-launch and slot release cleaning the slot copy.
    updateRun(run.id, {
      status: 'failed',
      error: 'Simulated pre-launch dispatch failure',
      steps: run.steps.map((step) => {
        if (['find-slot', 'grade', 'write-task', 'prepare'].includes(step.name)) {
          return { ...step, status: 'done' as const };
        }
        if (step.name === 'dispatch') {
          return {
            ...step,
            status: 'failed' as const,
            outputs: { failedPhase: 'before-worker-launch' },
          };
        }
        return step;
      }),
    });
    await updateSlotStatusIf(slotId, () => true, {
      current_run_id: null,
      lifecycle: 'ready',
      phase: null,
      agent: 'idle',
    });
    await rm(slotTaskDir, { recursive: true, force: true });
    assert.equal(existsSync(slotTaskDir), false);

    const beforeVerifies = verifiedDirs.length;
    const beforeLaunches = launchedCommands.length;
    const partialIO = new Map();
    let engineError: unknown;
    let engineDone: Promise<void> | undefined;
    await runReplayStep(
      { runId: run.id, stepName: 'dispatch', triggeredBy: 'operator' },
      () => undefined,
      {
        startEngine: (replayedRunId) => {
          engineDone = (async () => {
            try {
              await executeDispatchStep(replayedRunId, 1, {
                stepPartialIO: partialIO,
                blockedRunError: (message) => new Error(message),
              });
            } catch (error) {
              engineError = error;
            }
          })();
          return engineDone;
        },
      },
    );
    await engineDone;

    assert.equal(engineError, stopAtTmuxLaunch);
    assert.equal((await readSlotRow(slotId))?.current_run_id, run.id);
    assert.deepEqual(verifiedDirs.slice(beforeVerifies), [slotTaskDir, slotTaskDir]);
    assert.equal(launchedCommands.length, beforeLaunches + 1);
    assert.equal(partialIO.get(run.id)?.outputs?.failedPhase, 'worker-launch');
    verifyTaskExecutionProvenance(slotTaskDir, null);
  },
);
