import assert from 'node:assert/strict';
import { mock, test, type TestContext } from 'node:test';

await import('../runtime/mock-pty.test-support.js');
const { launch, launchedCommands, loadRealDispatch, slotCommands, slotId, stopAtTmuxLaunch } =
  await import('../run-engine/real-dispatch.test-support.js');

const blindTrial = await import('./blind-trial.js');
mock.module('./blind-trial.js', {
  namedExports: {
    ...blindTrial,
    auditBlindTrialTask: async () => undefined,
    verifyBlindTrialForDispatch: async () => undefined,
  },
});
/** Runs in the binding save's write turn, between its synced write and its rename. */
let duringBindingSave: (() => Promise<void>) | undefined;
const libraryBinding = await import('./blind-trial-library-binding.js');
mock.module('./blind-trial-library-binding.js', {
  namedExports: {
    ...libraryBinding,
    blindTrialDispatchBoundary: (
      ...[run, worker, inputsCurrent, generation]: Parameters<
        typeof libraryBinding.blindTrialDispatchBoundary
      >
    ) =>
      libraryBinding.blindTrialDispatchBoundary(
        run,
        worker,
        async () => {
          await inputsCurrent();
          await duringBindingSave?.();
        },
        generation,
      ),
  },
});
/** Runs while a launched worker gets ready for its prompt, before the prompt is marked sent. */
let beforePrompt: (() => Promise<void>) | undefined;
const sentPrompts: string[] = [];
const registry = await import('../runners/registry.js');
// An uncertain delivery ends the dispatch without stopping the stand-in worker.
const stopAtPrompt = new registry.PromptDeliveryUncertainError('Reached the worker prompt');
const { promptMutationStore } = await import('../runners/registry/input-transport.js');
mock.module('../runners/registry.js', {
  namedExports: {
    ...registry,
    captureRunnerPromptAcceptanceBaseline: async () => 0,
    sendRunnerPostLaunchPrompt: async (
      ...[, , , prompt]: Parameters<typeof registry.sendRunnerPostLaunchPrompt>
    ) => {
      await beforePrompt?.();
      await promptMutationStore.getStore()?.started();
      sentPrompts.push(prompt);
      throw stopAtPrompt;
    },
  },
});
const sessions = await import('../runners/session-process.js');
mock.module('../runners/session-process.js', {
  namedExports: {
    ...sessions,
    captureRunnerSessionMetadata: async () => ({ runnerSessionId: null, runnerSessionPath: null }),
    isRunnerAliveUnderPane: async () => launch.workerAlive,
    listRunnerSessionFiles: async () => [],
  },
});

const { createInitializedRun, executeDispatchStep } = await loadRealDispatch();
const { getRun, updateRun } = await import('../runs/store.js');
const { enqueueRunWrite } = await import('../runs/store/persistence.js');
const { runReplayStep } = await import('../methods/run/replay-step.js');

const GENERATION = 1;
const PREPARED = ['find-slot', 'grade', 'write-task', 'prepare'];

/** A blind trial at its DISPATCH step: its task is prepared and no worker has launched. */
async function trialAtDispatch(t: TestContext, runner: 'scripted' | 'claude' = 'scripted') {
  const { run } = await createInitializedRun(t, 'RD-4', runner);
  updateRun(run.id, {
    status: 'dispatching',
    steps: run.steps.map((step) => {
      if (step.name === 'dispatch')
        return { ...step, status: 'running', startedAt: new Date().toISOString() };
      return PREPARED.includes(step.name) ? { ...step, status: 'done' } : step;
    }),
    engineState: {
      ...run.engineState,
      generation: GENERATION,
      evalExperiment: {
        experimentId: 'experiment',
        experimentKey: 'key',
        experimentManifestPath: '/synthetic/experiment.json',
        packagePath: '/synthetic/candidate.json',
        candidateStrategyFingerprint: 'fingerprint',
        trialId: 'trial',
        blind: {
          version: 1,
          baseSha: 'a'.repeat(40),
          problemDigest: 'problem',
          referenceCommits: ['b'.repeat(40)],
          referencePatchId: 'reference',
          forbiddenInputs: [],
          isolation: {
            slotId,
            slotEpoch: 7,
            capsulePath: '/synthetic',
            repoKey: 'd'.repeat(64),
            verifiedAt: 'now',
          },
        },
      },
    },
  });
  return run.id;
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const generationOf = (id: string) => getRun(id)?.engineState?.generation;
const workerOf = (id: string) => getRun(id)?.agentContexts?.find(({ role }) => role === 'dev');

/** The engine's DISPATCH step for the first generation; resolves to what stopped it. */
async function dispatchRefusal(id: string): Promise<unknown> {
  try {
    await executeDispatchStep(id, GENERATION, {
      stepPartialIO: new Map(),
      blockedRunError: (message) => new Error(message),
    });
  } catch (error) {
    return error;
  }
  return undefined;
}

/** A real replay of DISPATCH that keeps the run, once it takes it, until `finish`. */
function operatorReplay(id: string) {
  let finish = () => {};
  const finished = new Promise<void>((resolve) => (finish = resolve));
  let planned = () => {};
  const atPlan = new Promise<void>((resolve) => (planned = resolve));
  let taken = () => {};
  const atTake = new Promise<void>((resolve) => (taken = resolve));
  const stop = new Error('Replay stops while it prepares the slot');
  let replay: Promise<unknown> | undefined;
  const start = () => {
    replay = runReplayStep(
      { runId: id, stepName: 'dispatch', triggeredBy: 'operator' },
      () => undefined,
      {
        afterSlotPlanning: async () => planned(),
        afterGenerationBump: async () => {
          taken();
          await finished;
          throw stop;
        },
      },
    );
    // Asserted in `settle`; a failure before then must not end the process.
    replay.catch(() => undefined);
    return replay;
  };
  return {
    /** Start it and return once it waits for the run's write turn. */
    queue: async () => {
      await Promise.race([atPlan, start()]);
      await nextTurn();
      assert.equal(generationOf(id), GENERATION, 'the replay is queued');
    },
    /** Start it and return once it has taken the run. */
    take: async () => {
      await Promise.race([atTake, start()]);
      assert.equal(generationOf(id), GENERATION + 1);
    },
    finish,
    settle: async () => {
      finish();
      assert.ok(replay, 'the replay started');
      await assert.rejects(replay, (error) => error === stop);
      assert.equal(generationOf(id), GENERATION + 1);
    },
  };
}

test('a blind trial that keeps its run launches its worker', async (t) => {
  const id = await trialAtDispatch(t);
  const before = launchedCommands.length;
  assert.equal(await dispatchRefusal(id), stopAtTmuxLaunch);
  assert.equal(launchedCommands.length, before + 1);
});

for (const behind of ['the binding save', 'the prompt marker'] as const) {
  test(`a replay queued behind ${behind} leaves the old dispatch no worker to start`, async (t) => {
    const id = await trialAtDispatch(t);
    const replay = operatorReplay(id);
    duringBindingSave =
      behind === 'the binding save'
        ? replay.queue
        : async () => {
            // Hold the next write turn until the marker's save waits behind it, then the replay.
            void enqueueRunWrite(id, async () => {
              while (!workerOf(id)?.promptDeliveryStartedAt) await nextTurn();
              await nextTurn();
              await replay.queue();
            });
          };
    const before = launchedCommands.length;
    let refusal: unknown;
    try {
      refusal = await dispatchRefusal(id);
    } finally {
      duringBindingSave = undefined;
      replay.finish();
    }
    await replay.settle();
    assert.match(String(refusal), /superseded while its worker was being dispatched/);
    assert.equal(launchedCommands.length, before, 'no launch command was sent');
    assert.equal(workerOf(id)?.status, 'launching', "the replay's records are untouched");
    // The save itself finished under the generation it was admitted at.
    const isolation = getRun(id)?.engineState?.evalExperiment?.blind?.isolation;
    assert.deepEqual(isolation?.recipeLibraryBinding, { recipeLibraryPath: null });
  });
}

for (const replayed of [false, true]) {
  test(`a worker that gets its task after launch ${replayed ? 'gets none once a replay took the run' : 'is sent its prompt'}`, async (t) => {
    const id = await trialAtDispatch(t, 'claude');
    const replay = operatorReplay(id);
    let commandsAtTake = 0;
    launch.passes = true;
    beforePrompt = replayed
      ? async () => {
          await replay.take();
          commandsAtTake = slotCommands.length;
        }
      : undefined;
    const before = { launches: launchedCommands.length, prompts: sentPrompts.length };
    let refusal: unknown;
    try {
      refusal = await dispatchRefusal(id);
    } finally {
      Object.assign(launch, { passes: false, workerAlive: false });
      beforePrompt = undefined;
      replay.finish();
    }
    assert.equal(launchedCommands.length, before.launches + 1);
    if (!replayed) {
      assert.equal(refusal, stopAtPrompt);
      assert.equal(sentPrompts.length, before.prompts + 1);
      return;
    }
    await replay.settle();
    assert.match(String(refusal), /superseded while its worker was being dispatched/);
    assert.equal(sentPrompts.length, before.prompts, 'no prompt was sent');
    assert.equal(slotCommands.length, commandsAtTake, "the replay's pane is left alone");
  });
}
