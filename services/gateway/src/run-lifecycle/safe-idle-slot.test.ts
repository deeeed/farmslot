import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { Run, SlotStatus, SlotWorkspace } from '@farmslot/protocol';

await import('../runtime/mock-pty.test-support.js');
const fleet = await import('../fleet/state.js');
const store = await import('../runs/store.js');
const { makeRun } = await import('../run-engine/test-fixtures.js');
let workspace: SlotWorkspace;
let runs: Run[];
let recovered: SlotWorkspace[];
let modes: (string | undefined)[];
let failure: string | undefined;
const slot: SlotStatus = {
  slot: 'proof',
  machine: 'local',
  project: 'proof',
  platform: 'cli',
  branch: 'main',
  enabled: true,
  dispatchable: true,
  lifecycle: 'ready',
  phase: null,
  agent: 'idle',
  warm: false,
  health: { ssh: 'OK', device: '-', devserver: 'OFF', cdp: 'OFF', fixtures: 'OK' },
  taskId: null,
  taskFile: null,
  dispatchedAt: null,
  completedAt: null,
  runner: null,
  model: null,
  deviceName: null,
  taskPhase: null,
  taskStepProgress: null,
};
mock.module('../fleet/state.js', {
  namedExports: { ...fleet, loadFleetStatus: async () => ({ slots: [slot] }) },
});
// Recovery admission reads the fleet too: load the recovery graph after this mock.
const work = await import('../methods/slot/workspace.js');
const recovery = await import('../methods/slot/recover-workspace.js');
let inspectGate: Promise<void> | undefined;
/** Thrown by the next inspection only. */
let inspectFailure: Error | undefined;
/** Thrown by the inspection after that one. */
let nextInspectFailure: Error | undefined;
const inspectOptions: unknown[] = [];
mock.module('../methods/slot/workspace.js', {
  namedExports: {
    ...work,
    inspectSlotWorkspace: async (_slotId: string, options?: unknown) => {
      inspectOptions.push(options);
      await inspectGate;
      const failure = inspectFailure;
      inspectFailure = nextInspectFailure;
      nextInspectFailure = undefined;
      if (failure) throw failure;
      return workspace;
    },
  },
});
mock.module('../methods/slot/recover-workspace.js', {
  namedExports: {
    ...recovery,
    recoverSlotWorkspace: async (
      params: Parameters<typeof recovery.recoverSlotWorkspace>[0],
      _emit: unknown,
      _signal: unknown,
      options: Parameters<typeof recovery.recoverSlotWorkspace>[3],
    ) => {
      modes.push(params.mode);
      parkRunIds.push(options?.parkRunId);
      parkHeads.push(options?.parkHeadSha);
      exactFlags.push(options?.exactWorkspace);
      assert.equal(options?.skipRecycle, true, 'automatic recovery explicitly keeps runtime cold');
      assert.ok(params.expectedWorkspace);
      recovered.push(workspace);
      return failure ? { refreshed: false, detail: failure } : { refreshed: true };
    },
  },
});
const state = await import('../core/state.js');
let slotRow: Record<string, unknown> | null = null;
mock.module('../core/state.js', {
  namedExports: { ...state, readSlotRow: async () => slotRow },
});
const leftover = await import('../evals/blind-trial-leftover.js');
/** The trial whose isolated Git the checkout still holds, if any. */
let marker: string | null = null;
const replays: unknown[] = [];
mock.module('../evals/blind-trial-leftover.js', {
  namedExports: {
    ...leftover,
    readSlotBlindTrialMarker: async () => marker,
    replayInterruptedBlindRestore: async (_slotId: string, error: unknown) => {
      replays.push(error);
    },
  },
});
let parkRunIds: (string | undefined)[];
let parkHeads: (string | undefined)[];
let exactFlags: (boolean | undefined)[] = [];
mock.module('../runs/store.js', {
  namedExports: {
    ...store,
    getAllRuns: () => runs,
    getRun: (id: string) => runs.find((run) => run.id === id),
    getRunWithArchived: async (id: string) => runs.find((run) => run.id === id),
    persistRunNow: async () => {},
    updateRunStep: (id: string, name: string, patch: Partial<Run['steps'][number]>) => {
      const run = runs.find((run) => run.id === id)!;
      Object.assign(run.steps.find((step) => step.name === name)!, patch);
      return run;
    },
  },
});
const { cleanIdleSlot, reuseSafeIdleSlot, checkoutBeforeIdleReturn, returnReleasedCheckoutToIdle } =
  await import('./safe-idle-slot.js');
beforeEach(() => {
  workspace = {
    epoch: 7,
    currentRunId: null,
    cleanupRunId: null,
    handoffRunId: null,
    recoveryId: null,
    branch: 'fix/merged',
    headSha: 'a'.repeat(40),
    dirtyFingerprint: 'b'.repeat(64),
    observedAt: new Date().toISOString(),
    defaultBranch: 'main',
    localDefaultSha: 'c'.repeat(40),
    defaultFetchedAt: null,
    remoteDefaultSha: 'c'.repeat(40),
    remoteObservedAt: new Date().toISOString(),
    behind: 1,
    remoteAdvanced: false,
    publication: 'merged',
    dirtyCount: 0,
    unpublishedCount: 0,
  };
  runs = [];
  recovered = [];
  modes = [];
  failure = undefined;
  parkRunIds = [];
  parkHeads = [];
  exactFlags = [];
  slotRow = null;
  marker = null;
  inspectGate = undefined;
  inspectOptions.length = 0;
  replays.length = 0;
  nextInspectFailure = undefined;
});

test('only an unowned default checkout at the remote default reads as clean, without recovery', async () => {
  Object.assign(workspace, { branch: 'main', headSha: 'c'.repeat(40), publication: 'baseline' });
  assert.equal(await cleanIdleSlot('proof'), true);
  assert.deepEqual(inspectOptions, [{ baselineOnly: true }], 'no fetch, no publication analysis');
  for (const change of [
    { dirtyCount: 1 },
    { publication: 'unknown' as const },
    { branch: 'fix/merged' },
    { currentRunId: 'finished-run' },
    { recoveryId: 'interrupted' },
  ]) {
    const clean = { ...workspace };
    Object.assign(workspace, change);
    assert.equal(await cleanIdleSlot('proof'), false, JSON.stringify(change));
    workspace = clean;
  }
  assert.deepEqual(recovered, []);
});

test('a clean probe that outlives its budget reads as not clean', async () => {
  Object.assign(workspace, { branch: 'main', headSha: 'c'.repeat(40), publication: 'baseline' });
  inspectGate = new Promise(() => {});
  const started = Date.now();
  assert.equal(await cleanIdleSlot('proof', 50), false);
  assert.ok(Date.now() - started < 5_000);
});
for (const publication of ['baseline', 'merged', 'pushed'] as const) {
  test(`clean ${publication} work uses fenced safe recovery`, async () => {
    workspace.publication = publication;
    assert.deepEqual(await reuseSafeIdleSlot('proof', () => {}), { kind: 'ready' });
    assert.equal(recovered.length, 1);
    assert.deepEqual(modes, ['safe']);
  });
}
for (const kind of ['dirty', 'unpushed'] as const) {
  test(`a finished blind trial's ${kind} candidate returns to idle; its branch and first output are kept`, async () => {
    if (kind === 'dirty') workspace.dirtyCount = 1;
    else workspace.publication = 'unpushed';
    assert.deepEqual(
      await reuseSafeIdleSlot('proof', () => {}, {
        epoch: 7,
        runId: null,
        retainedCandidate: true,
      }),
      { kind: 'ready' },
    );
    assert.deepEqual(modes, ['safe']);
  });
}
for (const kind of ['dirty', 'unpushed'] as const) {
  test(`${kind} work on main is preserved despite its branch name`, async () => {
    workspace.branch = 'main';
    if (kind === 'dirty') workspace.dirtyCount = 1;
    else workspace.publication = 'unpushed';
    const result = await reuseSafeIdleSlot('proof', () => {});
    assert.equal(result.kind, 'ready');
    assert.equal(recovered.length, 1, 'local work goes through fenced parking recovery');
  });
}
// F291 (c9562e49 on mini-mmt-3): a finished artifact-only run's own commits kept the next dispatch
// off its slot. Its idle return now asks the release to park them (the release owns the git).
const validationRun = (overrides: Partial<Run> = {}) => ({
  ...makeRun({
    id: 'validation',
    slotId: 'proof',
    flowType: 'dev',
    completionPolicy: 'artifact-only',
    branch: 'TAT-4146-feat-farm-validation',
    status: 'done',
    worktreeHeadAtDispatch: 'd'.repeat(40),
    steps: [{ name: 'prepare', status: 'done' }],
    ...overrides,
  }),
  releasedCheckout:
    'releasedCheckout' in overrides
      ? overrides.releasedCheckout
      : {
          slotId: 'proof',
          branch: 'TAT-4146-feat-farm-validation',
          headSha: 'a'.repeat(40),
          at: '2026-10-30T00:00:00.000Z',
        },
});
const releaseFor = (runId: string) =>
  reuseSafeIdleSlot('proof', () => {}, { epoch: 7, runId: null, recordRunId: runId });

for (const completionPolicy of ['artifact-only', 'default'] as const) {
  test(`a finished ${completionPolicy} run's own unpushed checkout returns to idle through a parking release`, async () => {
    const run = validationRun({ completionPolicy });
    runs = [run];
    workspace.branch = run.branch!;
    workspace.publication = 'unpushed';
    assert.deepEqual(await releaseFor(run.id), { kind: 'ready' });
    assert.deepEqual(modes, ['safe']);
    assert.deepEqual(parkRunIds, ['validation']);
  });
}

test('ownerless history without a recorded head cannot reclaim reused-branch commits', async () => {
  const run = validationRun({ releasedCheckout: undefined });
  runs = [run];
  workspace.branch = run.branch!;
  workspace.publication = 'unpushed';
  assert.equal((await releaseFor(run.id)).kind, 'ready');
  assert.deepEqual(parkRunIds, [undefined], 'unattributed work is prior work, not a checkpoint');
});

test("work that isn't a finished run's own is still kept", async () => {
  workspace.publication = 'unpushed';
  for (const [label, run, setup] of [
    ['a run still working', validationRun({ status: 'monitoring' }), () => {}],
    ['another branch', validationRun(), () => (workspace.branch = 'someone-else')],
    ['dirty files', validationRun(), () => (workspace.dirtyCount = 1)],
    ['the default branch', validationRun({ branch: 'main' }), () => {}],
  ] as const) {
    runs = [run];
    workspace.branch = run.branch!;
    workspace.dirtyCount = 0;
    setup();
    assert.equal((await releaseFor(run.id)).kind, 'ready', label);
  }
  // Without a named run nothing is parked, however parkable the checkout looks.
  runs = [validationRun()];
  workspace.branch = 'TAT-4146-feat-farm-validation';
  assert.equal(
    (await reuseSafeIdleSlot('proof', () => {}, { epoch: 7, runId: null })).kind,
    'ready',
  );
  assert.ok(recovered.length > 0);
});

test('a checkout COMPLETE already released returns to idle when its run closes', async () => {
  const run: Run = {
    ...validationRun(),
    releasedCheckout: {
      slotId: 'proof',
      branch: 'TAT-4146-feat-farm-validation',
      headSha: 'a'.repeat(40),
      at: '2026-11-01T10:00:00.000Z',
    },
  };
  runs = [run];
  workspace.branch = run.branch!;
  workspace.publication = 'unpushed';
  for (const owner of ['successor', null] as const) {
    slotRow = { slot_epoch: 7, current_run_id: owner, cleanup_run_id: null, handoff_run_id: null };
    const result = await returnReleasedCheckoutToIdle(run, () => {});
    if (owner) assert.equal(result, null, 'a slot another run owns is left alone');
    else assert.deepEqual(result, { kind: 'ready' });
  }
  assert.deepEqual(parkRunIds, ['validation']);
  assert.equal(
    await returnReleasedCheckoutToIdle({ ...run, status: 'completing' }, () => {}),
    null,
  );
  // Without the head COMPLETE recorded, or with another head checked out, nothing parks.
  assert.equal(
    await returnReleasedCheckoutToIdle({ ...run, releasedCheckout: undefined }, () => {}),
    null,
  );
  workspace.headSha = 'e'.repeat(40);
  assert.equal((await returnReleasedCheckoutToIdle(run, () => {}))?.kind, 'ready');
  assert.deepEqual(parkRunIds, ['validation', undefined]);
});

test('the automatic retry returns only the exact released head, clean', async () => {
  const run: Run = {
    ...validationRun(),
    releasedCheckout: {
      slotId: 'proof',
      branch: 'TAT-4146-feat-farm-validation',
      headSha: 'a'.repeat(40),
      at: '2026-11-01T10:00:00.000Z',
    },
  };
  runs = [run];
  workspace.branch = run.branch!;
  workspace.publication = 'unpushed';
  slotRow = { slot_epoch: 7, current_run_id: null, cleanup_run_id: null, handoff_run_id: null };
  for (const changed of [
    { headSha: 'e'.repeat(40) },
    { dirtyCount: 1 },
    { branch: 'someone-else' },
  ]) {
    const before = { ...workspace };
    Object.assign(workspace, changed);
    const result = await returnReleasedCheckoutToIdle(run, () => {}, { exactHead: true });
    assert.equal(result?.kind, 'unavailable', JSON.stringify(changed));
    assert.match(
      result?.kind === 'unavailable' ? result.reason : '',
      /Checkout changed since the run released it/,
    );
    Object.assign(workspace, before);
  }
  assert.deepEqual(recovered, [], 'a changed checkout is never reset automatically');
  assert.deepEqual(await returnReleasedCheckoutToIdle(run, () => {}, { exactHead: true }), {
    kind: 'ready',
  });
  assert.deepEqual(parkRunIds, ['validation']);
  assert.deepEqual(parkHeads, ['a'.repeat(40)]);
  assert.deepEqual(exactFlags, [true], 'recovery re-checks the same identity after inspecting');
});

test('a node disconnect at the first inspection refuses before any mark; the return succeeds once it is back', async () => {
  const { NodeExecUnconfirmedError } = await import('../fleet/node-rpc.js');
  const run: Run = {
    ...validationRun(),
    releasedCheckout: {
      slotId: 'proof',
      branch: 'TAT-4146-feat-farm-validation',
      headSha: 'a'.repeat(40),
      at: '2026-11-01T10:00:00.000Z',
    },
  };
  runs = [run];
  workspace.branch = run.branch!;
  workspace.publication = 'unpushed';
  slotRow = { slot_epoch: 7, current_run_id: null, cleanup_run_id: null, handoff_run_id: null };
  // mini-mmt-3 after 75fa351c: the node's socket closed while the fetch ran.
  inspectFailure = new NodeExecUnconfirmedError('mini', 'gw-1-1', 'disconnected');
  const refused = await returnReleasedCheckoutToIdle(run, () => {}, { exactHead: true });
  assert.equal(refused?.kind, 'unavailable');
  assert.match(
    refused?.kind === 'unavailable' ? refused.reason : '',
    /unconfirmed closeout \(disconnected\)/,
  );
  assert.deepEqual(recovered, [], 'nothing marked, parked or reset while the node was away');
  // The node is back: the same strict return settles the slot, parking the run's head.
  assert.deepEqual(await returnReleasedCheckoutToIdle(run, () => {}, { exactHead: true }), {
    kind: 'ready',
  });
  assert.deepEqual(parkRunIds, ['validation']);
  assert.deepEqual(parkHeads, ['a'.repeat(40)]);
});

// A done blind trial whose terminal restore never ran left the checkout on its isolated Git:
// no origin, protocol.allow=never. The idle return's fetch fails until the Git is restored, and
// only the fenced recovery may restore it, after the ownership and admission checks.
test("an ended blind trial's leftover Git goes to the fenced recovery, never restored before it", async () => {
  workspace.publication = 'baseline';
  Object.assign(workspace, { branch: 'main', headSha: 'c'.repeat(40) });
  marker = 'trial-done';
  inspectFailure = new Error('Cannot fetch the default branch (exit 128)');
  assert.deepEqual(await reuseSafeIdleSlot('proof', () => {}, { epoch: 7, runId: null }), {
    kind: 'ready',
  });
  assert.deepEqual(inspectOptions, [{ fetch: true }, undefined], 'inspected again without a fetch');
  assert.equal(recovered.length, 1, 'isolated Git at the default head still takes the recovery');
});

test('a restore stopped between its Git renames is replayed before the idle return inspects', async () => {
  workspace.publication = 'baseline';
  Object.assign(workspace, { branch: 'main', headSha: 'c'.repeat(40) });
  marker = 'trial-gap';
  inspectFailure = new Error('Cannot fetch the default branch (exit 128)');
  const noGit = new Error('not a git repository');
  nextInspectFailure = noGit;
  assert.deepEqual(await reuseSafeIdleSlot('proof', () => {}, { epoch: 7, runId: null }), {
    kind: 'ready',
  });
  assert.deepEqual(replays, [noGit], 'the replay saw the failed inspection');
  assert.deepEqual(inspectOptions, [{ fetch: true }, undefined, undefined]);
  assert.equal(recovered.length, 1, 'the fenced recovery still runs after the replay');
});

test('a successor claim seen on the leftover inspection refuses before any restore', async () => {
  marker = 'trial-done';
  inspectFailure = new Error('Cannot fetch the default branch (exit 128)');
  workspace.epoch = 8;
  workspace.currentRunId = 'next';
  const result = await reuseSafeIdleSlot('proof', () => {}, { epoch: 7, runId: null });
  assert.deepEqual(result, {
    kind: 'unavailable',
    reason: 'Slot ownership changed before idle return',
  });
  assert.deepEqual(recovered, [], 'the recovery that restores Git never started');
});

test('a fetch failure with no leftover trial Git keeps its own reason', async () => {
  inspectFailure = new Error('Cannot fetch the default branch (exit 128)');
  const result = await reuseSafeIdleSlot('proof', () => {}, { epoch: 7, runId: null });
  assert.deepEqual(result, {
    kind: 'unavailable',
    reason: 'Cannot fetch the default branch (exit 128)',
  });
  assert.deepEqual(inspectOptions, [{ fetch: true }]);
  assert.deepEqual(recovered, []);
});

test('unknown remote publication preserves local work before reset', async () => {
  workspace.publication = 'unknown';
  workspace.error = 'Publication ref is absent';
  for (const retainedCandidate of [false, true])
    assert.deepEqual(
      await reuseSafeIdleSlot('proof', () => {}, { epoch: 7, runId: null, retainedCandidate }),
      { kind: 'ready' },
    );
  assert.equal(recovered.length, 2);
});
test('a released successor epoch refuses an older terminal cleanup', async () => {
  const result = await reuseSafeIdleSlot('proof', () => {}, { epoch: 6, runId: null });
  assert.equal(result.kind, 'unavailable');
  assert.deepEqual(recovered, []);
});
test('a foreign owner or handoff refuses terminal normalization', async () => {
  for (const field of ['currentRunId', 'handoffRunId', 'cleanupRunId'] as const) {
    workspace[field] = 'successor';
    assert.equal(
      (await reuseSafeIdleSlot('proof', () => {}, { epoch: 7, runId: null })).kind,
      'unavailable',
    );
    workspace[field] = null;
  }
  assert.deepEqual(recovered, []);
});
test('retains settlement HEAD rather than dispatch HEAD before normalization', async () => {
  const run = makeRun({
    id: 'old',
    slotId: 'proof',
    branch: workspace.branch,
    status: 'done',
    worktreeHeadAtDispatch: 'd'.repeat(40),
    steps: [{ name: 'prepare', status: 'done' }],
  });
  runs = [run];
  await reuseSafeIdleSlot('proof', () => {});
  assert.deepEqual(checkoutBeforeIdleReturn(run), {
    slotId: 'proof',
    branch: workspace.branch,
    headSha: workspace.headSha,
  });
});
test('a failed recovery remains unavailable with its actual reason', async () => {
  failure = 'Fixture verification failed';
  assert.deepEqual(await reuseSafeIdleSlot('proof', () => {}), {
    kind: 'unavailable',
    reason: failure,
  });
});

test('a parked predecessor protects an ownerless workspace but permits a named finished successor', async (t) => {
  const parked = store.createRun({
    project: 'proof',
    flowType: 'dev',
    mode: 'autonomous',
    ticketOrPr: 'PROOF-PARK',
  });
  const successor = store.createRun({
    project: 'proof',
    flowType: 'dev',
    mode: 'autonomous',
    ticketOrPr: 'PROOF-SUCCESSOR',
  });
  t.after(async () => {
    for (const run of [parked, successor]) {
      store.updateRun(run.id, { status: 'done', slotId: null, park: undefined });
      await store.deleteRun(run.id);
    }
  });
  const at = new Date().toISOString();
  store.updateRun(parked.id, {
    status: 'human-gating',
    slotId: 'proof',
    steps: [
      { name: 'complete', status: 'done', outputs: { slotDisposition: 'gate-held' } },
      { name: 'human-gate', status: 'running' },
    ],
    park: {
      version: 1,
      operationId: 'park-operation',
      previewId: 'preview',
      runId: parked.id,
      generation: 0,
      machine: 'local',
      slotId: 'proof',
      mode: 'release',
      phase: 'parked',
      slotDisposition: 'freed',
      slotFreedAt: at,
      prePauseStatus: 'human-gating',
      prePauseCurrentStep: { index: 1, name: 'human-gate', status: 'running' },
      resourceManifest: { capturedAt: at, resources: [], capabilityLeases: [] },
      recoveryHandle: null,
      errors: [],
      residuals: { runner: 'stopped', resources: [] },
      createdAt: at,
      updatedAt: at,
    },
  });
  store.updateRun(successor.id, { status: 'done', slotId: 'proof' });
  const gates = await import('../run-engine/gate-held-lifecycle.js');
  assert.equal(
    gates.findGateParkedRunForSlot('proof')?.id,
    parked.id,
    'fixture is an actual retained gate park',
  );
  assert.match(
    (await work.workspaceProtectedReason('proof', { current_run_id: null })) ?? '',
    /parked workspace/,
  );
  assert.equal(
    await work.workspaceProtectedReason('proof', { current_run_id: successor.id }),
    undefined,
  );
  assert.equal(store.getRun(parked.id)?.park?.slotDisposition, 'freed');
});

test('an active skip-prepare successor protects a finished parent checkout', async (t) => {
  const child = store.createRun({
    project: 'proof',
    flowType: 'dev',
    mode: 'autonomous',
    ticketOrPr: 'PROOF-PINNED',
  });
  t.after(async () => {
    store.updateRun(child.id, { status: 'done', slotId: null });
    await store.deleteRun(child.id);
  });
  store.updateRun(child.id, {
    status: 'monitoring',
    slotId: 'proof',
    engineState: { generation: 0, flags: { skipPrepare: true } },
    steps: [{ name: 'find-slot', status: 'done' }],
  });
  assert.match(
    (await work.workspaceProtectedReason('proof', { current_run_id: 'finished-parent' })) ?? '',
    /still needs this checkout/,
  );
});

test('a successor settlement cannot replace the predecessor checkout receipt', async () => {
  const predecessor = makeRun({
    id: 'predecessor',
    slotId: 'proof',
    branch: workspace.branch,
    status: 'done',
    steps: [
      {
        name: 'prepare',
        status: 'done',
        outputs: {
          checkoutBeforeIdleReturn: {
            slotId: 'proof',
            branch: workspace.branch,
            headSha: '1'.repeat(40),
          },
        },
      },
    ],
  });
  const successor = makeRun({
    id: 'successor',
    slotId: 'proof',
    branch: workspace.branch,
    status: 'done',
    steps: [{ name: 'prepare', status: 'done' }],
  });
  runs = [predecessor, successor];
  workspace.currentRunId = successor.id;
  await reuseSafeIdleSlot('proof', () => {}, {
    epoch: 7,
    runId: successor.id,
    recordRunId: successor.id,
  });
  assert.equal(checkoutBeforeIdleReturn(predecessor)?.headSha, '1'.repeat(40));
  assert.equal(checkoutBeforeIdleReturn(successor)?.headSha, workspace.headSha);
  workspace.headSha = '2'.repeat(40);
  await reuseSafeIdleSlot('proof', () => {}, {
    epoch: 7,
    runId: successor.id,
    recordRunId: successor.id,
  });
  assert.equal(checkoutBeforeIdleReturn(predecessor)?.headSha, '1'.repeat(40));
  assert.equal(
    checkoutBeforeIdleReturn(successor)?.headSha,
    workspace.headSha,
    'the named run can record its own later settlement',
  );
});

test('an owning replay may park its newly inspected head beyond an earlier checkpoint', async () => {
  const run = validationRun();
  runs = [run];
  workspace.currentRunId = run.id;
  workspace.branch = run.branch!;
  workspace.publication = 'unpushed';
  workspace.headSha = 'b'.repeat(40);
  assert.deepEqual(
    await reuseSafeIdleSlot('proof', () => {}, {
      epoch: 7,
      runId: run.id,
      recordRunId: run.id,
    }),
    { kind: 'ready' },
  );
  assert.deepEqual(parkHeads, [workspace.headSha]);
});

test('finished artifact-only runs on detached HEAD or default branch do not pass parkRunId', async () => {
  for (const branch of ['HEAD', 'main'] as const) {
    parkRunIds = [];
    parkHeads = [];
    const run = makeRun({
      id: `artifact-${branch}`,
      slotId: 'proof',
      branch,
      flowType: 'dev',
      lane: 'comparison',
      completionPolicy: 'artifact-only',
      status: 'done',
      steps: [{ name: 'prepare', status: 'done' }],
    });
    runs = [run];
    workspace.currentRunId = run.id;
    workspace.branch = branch;
    workspace.publication = 'merged';
    workspace.headSha = 'c'.repeat(40);
    assert.deepEqual(
      await reuseSafeIdleSlot('proof', () => {}, {
        epoch: 7,
        runId: run.id,
        recordRunId: run.id,
      }),
      { kind: 'ready' },
      `branch=${branch}`,
    );
    assert.deepEqual(parkRunIds, [undefined], `parkRunId must stay unset for branch=${branch}`);
  }
});
