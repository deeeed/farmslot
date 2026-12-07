// @farmslot:serial — snapshots, overwrites, and restores the shared root `.farm-status.json`.
import assert from 'node:assert/strict';
import test from 'node:test';

import { PipelineSteps, type Run } from '@farmslot/protocol';

import '../../core/private-pool.test-support.js';

import { canCollectRecipeArtifacts } from '../../run-lifecycle/recipe-artifacts.js';
import { createRun, deleteRun, getRun, updateRun } from '../../runs/store.js';

import { slotRelease } from './release.js';

// These tests resolve the committed demo pool's slots (demo-work-1), which the
// loaders hide unless explicitly opted in.
process.env.FARMSLOT_DEMO_POOL = '1';

async function cleanupRun(runId: string): Promise<void> {
  if (!getRun(runId)) return;
  updateRun(runId, { status: 'done', completedAt: new Date().toISOString() });
  await deleteRun(runId);
}

const noopEmit = () => {};

test('slotRelease rejects gate-held publication runs before teardown', async (t) => {
  const slotId = 'demo-work-1';
  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: `PROJ-${Date.now()}-release-guard`,
    slotId,
  });
  t.after(() => cleanupRun(run.id));
  updateRun(run.id, {
    status: 'blocked',
    steps: [
      {
        name: PipelineSteps.COMPLETE,
        status: 'done',
        outputs: { slotDisposition: 'gate-held' },
      },
    ],
    decisions: [
      {
        id: 'decision-1',
        type: 'engine_human_gate',
        title: 'Gate',
        description: 'Review package',
        actions: [],
        createdAt: new Date().toISOString(),
      },
    ],
  });

  await assert.rejects(
    () => slotRelease({ slotId }, noopEmit),
    new RegExp(`gate-held for run ${run.id}`),
  );
});

test('slotRelease rejects human-gating gate-held runs before teardown', async (t) => {
  const slotId = 'demo-work-1';
  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: `PROJ-${Date.now()}-human-gating`,
    slotId,
  });
  t.after(() => cleanupRun(run.id));
  updateRun(run.id, {
    status: 'human-gating',
    steps: [
      {
        name: PipelineSteps.COMPLETE,
        status: 'done',
        outputs: { slotDisposition: 'gate-held' },
      },
    ],
  });

  await assert.rejects(
    () => slotRelease({ slotId }, noopEmit),
    new RegExp(`gate-held for run ${run.id}`),
  );
});

test('slotRelease rejects post-approval gate-held runs until FINALIZE completes', async (t) => {
  const slotId = 'demo-work-1';
  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: `PROJ-${Date.now()}-finalize-guard`,
    slotId,
  });
  t.after(() => cleanupRun(run.id));
  updateRun(run.id, {
    status: 'completing',
    steps: [
      {
        name: PipelineSteps.COMPLETE,
        status: 'done',
        outputs: { slotDisposition: 'gate-held' },
      },
      { name: PipelineSteps.FINALIZE, status: 'running' },
    ],
    decisions: [
      {
        id: 'decision-1',
        type: 'engine_human_gate',
        title: 'Gate',
        description: 'Review package',
        actions: [],
        createdAt: new Date().toISOString(),
        resolvedAt: new Date().toISOString(),
        resolvedAction: 'approve-publish',
      },
    ],
  });

  await assert.rejects(
    () => slotRelease({ slotId }, noopEmit),
    new RegExp(`gate-held for run ${run.id}`),
  );
});

test('slotRelease with expectedRunId leaves a slot held by a different run untouched', async (t) => {
  const slotId = 'demo-work-1';
  const rival = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: `PROJ-${Date.now()}-owner-binding`,
    slotId,
  });
  t.after(() => cleanupRun(rival.id));
  // Self-contained slot row: CI status files have no demo rows, and the
  // status helpers no-op on missing slots.
  const { readFile, rm, writeFile } = await import('node:fs/promises');
  const { statusFile } = await import('../../core/state.js');
  const { readSlotField } = await import('../../core/index.js');
  const priorStatus = await readFile(statusFile, 'utf8').catch(() => null);
  const data = priorStatus ? JSON.parse(priorStatus) : { slots: [] };
  const others = (data.slots ?? []).filter((row: { slot: string }) => row.slot !== slotId);
  await writeFile(
    statusFile,
    JSON.stringify(
      {
        ...data,
        slots: [
          ...others,
          { slot: slotId, lifecycle: 'busy', phase: 'working', current_run_id: rival.id },
        ],
      },
      null,
      2,
    ) + '\n',
  );
  t.after(async () => {
    if (priorStatus == null) await rm(statusFile, { force: true });
    else await writeFile(statusFile, priorStatus);
  });

  const result = await slotRelease({ slotId, expectedRunId: 'some-other-run' }, noopEmit);

  assert.deepEqual(result, {
    released: false,
    reason: `Slot ${slotId} is held by run ${rival.id}, not run some-other-run`,
  });
  assert.equal(await readSlotField(slotId, 'current_run_id'), rival.id, 'claim untouched');
});

test('slotRelease bound to the owner still refuses a slot already mid-release', async (t) => {
  const slotId = 'demo-work-1';
  const owner = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: `PROJ-${Date.now()}-releasing-fence`,
    slotId,
  });
  t.after(() => cleanupRun(owner.id));
  const { readFile, rm, writeFile } = await import('node:fs/promises');
  const { statusFile } = await import('../../core/state.js');
  const { readSlotField } = await import('../../core/index.js');
  const priorStatus = await readFile(statusFile, 'utf8').catch(() => null);
  const data = priorStatus ? JSON.parse(priorStatus) : { slots: [] };
  const others = (data.slots ?? []).filter((row: { slot: string }) => row.slot !== slotId);
  await writeFile(
    statusFile,
    JSON.stringify(
      {
        ...data,
        slots: [
          ...others,
          // An in-flight teardown owns this slot; a bound release joining at
          // the same epoch would run a second destructive pass.
          { slot: slotId, lifecycle: 'busy', phase: 'releasing', current_run_id: owner.id },
        ],
      },
      null,
      2,
    ) + '\n',
  );
  t.after(async () => {
    if (priorStatus == null) await rm(statusFile, { force: true });
    else await writeFile(statusFile, priorStatus);
  });

  const result = await slotRelease({ slotId, expectedRunId: owner.id }, noopEmit);

  assert.deepEqual(result, { released: false, reason: `Slot ${slotId} is already being released` });
  assert.equal(await readSlotField(slotId, 'phase'), 'releasing', 'fence untouched');
});

test('concurrent slotRelease calls for one slot coalesce onto a single in-flight teardown', async (t) => {
  const slotId = 'demo-work-1';
  // Reuse the gate-held rejection path: both callers must observe the SAME
  // teardown attempt (one underlying promise), not two parallel teardowns.
  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: `PROJ-${Date.now()}-coalesce`,
    slotId,
  });
  t.after(() => cleanupRun(run.id));
  updateRun(run.id, {
    status: 'blocked',
    steps: [
      { name: PipelineSteps.COMPLETE, status: 'done', outputs: { slotDisposition: 'gate-held' } },
    ],
    decisions: [
      {
        id: 'decision-coalesce',
        type: 'engine_human_gate',
        title: 'Gate',
        description: 'Review package',
        actions: [],
        createdAt: new Date().toISOString(),
      },
    ],
  });

  const first = slotRelease({ slotId }, noopEmit);
  const second = slotRelease({ slotId }, noopEmit);
  const results = await Promise.allSettled([first, second]);
  assert.equal(results[0].status, 'rejected');
  assert.equal(results[1].status, 'rejected');
  // Coalesced: both callers surfaced the SAME underlying failure.
  assert.equal(
    (results[0] as PromiseRejectedResult).reason,
    (results[1] as PromiseRejectedResult).reason,
  );
});

test('a slot release is visible to the reconciler for as long as it runs', async (t) => {
  // The reconciler reclaims a releasing fence older than its bound unless a
  // teardown is registered. An operator release must register, or one that
  // outlives the bound is reset to ready mid-teardown.
  const { isTerminalTeardownInFlight } =
    await import('../../run-engine/terminal-teardown-registry.js');
  const slotId = 'demo-work-1';
  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: `PROJ-${Date.now()}-registry`,
    slotId,
  });
  t.after(() => cleanupRun(run.id));
  updateRun(run.id, {
    status: 'blocked',
    steps: [
      { name: PipelineSteps.COMPLETE, status: 'done', outputs: { slotDisposition: 'gate-held' } },
    ],
    decisions: [
      {
        id: 'decision-registry',
        type: 'engine_human_gate',
        title: 'Gate',
        description: 'Review package',
        actions: [],
        createdAt: new Date().toISOString(),
      },
    ],
  });

  const release = slotRelease({ slotId }, noopEmit);
  assert.equal(isTerminalTeardownInFlight(slotId), true, 'registered while running');
  await assert.rejects(release, /gate-held/);
  assert.equal(isTerminalTeardownInFlight(slotId), false, 'cleared once settled, even on failure');
});

// ─── ADR-054 free-slot at an operator wait ───

function freedGateParkRecord(runId: string, slotId: string) {
  return {
    version: 1 as const,
    operationId: `park-${runId}`,
    previewId: `preview-${runId}`,
    runId,
    generation: 1,
    machine: 'demo',
    slotId,
    mode: 'release' as const,
    phase: 'parked' as const,
    slotDisposition: 'freed' as const,
    slotFreedAt: new Date().toISOString(),
    prePauseStatus: 'human-gating' as const,
    prePauseCurrentStep: { index: 1, name: 'human-gate', status: 'running' as const },
    resourceManifest: {
      capturedAt: new Date().toISOString(),
      resources: [],
      capabilityLeases: [],
    },
    recoveryHandle: null,
    errors: [],
    residuals: { runner: 'stopped' as const, resources: [] },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

async function seedSlotRow(
  t: { after: (fn: () => void | Promise<void>) => void },
  slotId: string,
  row: Record<string, unknown>,
): Promise<void> {
  const { readFile, rm, writeFile } = await import('node:fs/promises');
  const { statusFile } = await import('../../core/state.js');
  const priorStatus = await readFile(statusFile, 'utf8').catch(() => null);
  const data = priorStatus ? JSON.parse(priorStatus) : { slots: [] };
  const others = (data.slots ?? []).filter((entry: { slot: string }) => entry.slot !== slotId);
  await writeFile(
    statusFile,
    JSON.stringify({ ...data, slots: [...others, { slot: slotId, ...row }] }, null, 2) + '\n',
  );
  t.after(async () => {
    if (priorStatus == null) await rm(statusFile, { force: true });
    else await writeFile(statusFile, priorStatus);
  });
}

test('slotRelease refuses to destroy a gate-parked run park record on the freed slot', async (t) => {
  const slotId = 'demo-work-1';
  const parked = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: `PROJ-${Date.now()}-park-guard`,
    slotId,
  });
  t.after(() => cleanupRun(parked.id));
  updateRun(parked.id, {
    status: 'human-gating',
    steps: [
      { name: PipelineSteps.COMPLETE, status: 'done', outputs: { slotDisposition: 'gate-held' } },
      { name: PipelineSteps.HUMAN_GATE, status: 'running' },
    ],
    park: freedGateParkRecord(parked.id, slotId),
  });
  // The park released ownership, so the row is ready and unowned.
  await seedSlotRow(t, slotId, {
    lifecycle: 'ready',
    phase: null,
    agent: 'idle',
    current_run_id: null,
  });

  await assert.rejects(
    () => slotRelease({ slotId }, noopEmit),
    new RegExp(`park record for gate-parked run ${parked.id}`),
  );
});

test('slotRelease refuses the active new occupant of a slot a gate park freed', async (t) => {
  const slotId = 'demo-work-1';
  const parked = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: `PROJ-${Date.now()}-park-successor`,
    slotId,
  });
  const occupant = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: `PROJ-${Date.now()}-park-successor-new`,
    slotId,
  });
  t.after(() => cleanupRun(parked.id));
  t.after(() => cleanupRun(occupant.id));
  updateRun(parked.id, {
    status: 'human-gating',
    steps: [
      { name: PipelineSteps.COMPLETE, status: 'done', outputs: { slotDisposition: 'gate-held' } },
      { name: PipelineSteps.HUMAN_GATE, status: 'running' },
    ],
    park: freedGateParkRecord(parked.id, slotId),
  });
  updateRun(occupant.id, { status: 'monitoring' });
  // The successor claimed the freed slot.
  await seedSlotRow(t, slotId, {
    lifecycle: 'busy',
    phase: 'working',
    agent: 'working',
    current_run_id: occupant.id,
  });

  await assert.rejects(
    () => slotRelease({ slotId }, noopEmit),
    (error: Error) => {
      // The park guard let this release through. It then stops at the next
      // check in slotReleaseImpl — the operator-root safety assert, which the
      // committed demo pool's `"repo": "."` slot always trips — instead of
      // running a destructive teardown inside this test.
      assert.doesNotMatch(error.message, /park record for gate-parked run/);
      assert.match(error.message, /non-terminal run/);
      return true;
    },
  );
});

/** A local slot on a temp git repo on `branch`, from a fixture pool file. */
async function fixtureSlot(
  t: test.TestContext,
  label: string,
  branch: string,
  project = 'farmslot-farm',
): Promise<string> {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { poolDirectory } = await import('../../core/config.js');
  const root = mkdtempSync(path.join(os.tmpdir(), `farmslot-release-${label}-`));
  const slotId = `release-${label}-${process.pid}`;
  const poolFile = path.join(poolDirectory(), `release-${label}-fixture-${process.pid}.json`);
  t.after(() => {
    rmSync(poolFile, { force: true });
    rmSync(root, { recursive: true, force: true });
  });
  const git = (...args: string[]) => {
    const isolated = ['-c', 'core.hooksPath=.git/hooks', '-c', 'commit.gpgsign=false'];
    const identity = ['-c', 'user.email=t@example.com', '-c', 'user.name=T'];
    const result = spawnSync('git', [...isolated, ...identity, ...args], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  };
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  if (branch !== 'main') git('checkout', '-q', '-b', branch);
  writeFileSync(
    poolFile,
    JSON.stringify({
      machine: os.hostname(),
      project,
      platform: 'cli',
      host: 'localhost',
      ssh_user: os.userInfo().username,
      slots: [{ id: slotId, repo: root, session: slotId }],
    }),
  );
  return slotId;
}

test('slotRelease parks dirty unpublished work and continues through the guarded reset', async (t) => {
  const { writeFileSync } = await import('node:fs');
  const path = await import('node:path');
  const { loadSlotVars, readSlotField } = await import('../../core/index.js');
  const slotId = await fixtureSlot(t, 'unmerged', 'PROJ-1-unmerged');
  const { execFileSync } = await import('node:child_process');
  const vars = await loadSlotVars(slotId);
  const remote = path.join(path.dirname(vars.remoteRepo), 'origin.git');
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(remote, { recursive: true, force: true });
  });
  execFileSync('git', ['clone', '--bare', vars.remoteRepo, remote]);
  execFileSync('git', ['-C', vars.remoteRepo, 'remote', 'add', 'origin', remote]);
  execFileSync('git', ['-C', vars.remoteRepo, 'push', 'origin', 'HEAD:main']);
  writeFileSync(
    path.join((await loadSlotVars(slotId)).remoteRepo, 'fix.txt'),
    'work in progress\n',
  );
  await seedSlotRow(t, slotId, { lifecycle: 'busy', phase: 'working', agent: 'working' });
  const result = await slotRelease({ slotId }, noopEmit);
  assert.equal(result.released, true);
  assert.equal(await readSlotField(slotId, 'lifecycle'), 'ready');
  const saved = await readSlotField(slotId, 'parked_work');
  assert.ok(saved && typeof saved === 'object' && 'count' in saved && Number(saved.count) > 0);
});

test('release drops a published branch whose PR was squash-merged and deleted on origin', async (t) => {
  const path = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { loadSlotVars, readSlotField } = await import('../../core/index.js');
  const slotId = await fixtureSlot(t, 'merged', 'PROJ-2-merged');
  const vars = await loadSlotVars(slotId);
  const remote = path.join(path.dirname(vars.remoteRepo), 'origin-merged.git');
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(remote, { recursive: true, force: true });
  });
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        vars.remoteRepo,
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.email=t@example.com',
        '-c',
        'user.name=T',
        ...args,
      ],
      { encoding: 'utf8' },
    ).trim();
  const base = git('rev-parse', 'HEAD');
  git('commit', '-q', '--allow-empty', '-m', 'the PR');
  execFileSync('git', ['clone', '-q', '--bare', vars.remoteRepo, remote]);
  git('remote', 'add', 'origin', remote);
  git('push', '-q', 'origin', `${base}:refs/heads/main`, 'PROJ-2-merged');
  git('fetch', '-q', 'origin');
  // GitHub deletes the branch on merge; the slot still has origin/PROJ-2-merged.
  execFileSync('git', ['-C', remote, 'update-ref', '-d', 'refs/heads/PROJ-2-merged']);
  const run = createRun({ flowType: 'dev', project: 'farmslot-farm', ticketOrPr: 'PROJ-2' });
  t.after(() => cleanupRun(run.id));
  updateRun(run.id, {
    status: 'done',
    completedAt: new Date().toISOString(),
    slotId,
    branch: 'PROJ-2-merged',
    worktreeHeadAtDispatch: base,
  });
  await seedSlotRow(t, slotId, {
    lifecycle: 'held',
    phase: 'pr-watch',
    agent: 'idle',
    current_run_id: run.id,
  });
  const result = await slotRelease({ slotId, expectedRunId: run.id }, noopEmit);
  assert.equal(result.released, true);
  assert.equal(await readSlotField(slotId, 'lifecycle'), 'ready');
  assert.equal(git('branch', '--list', 'PROJ-2-merged*'), '', 'no kept branch and no -kept- copy');
});

test('only a named force release detaches an active find-slot owner', async (t) => {
  const { readSlotField } = await import('../../core/index.js');
  const slotId = await fixtureSlot(t, 'owner-detach', 'main');
  // Claimed by its find-slot step, which has not returned yet.
  const owner = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: `PROJ-${Date.now()}-find-slot-owner`,
    slotId,
  });
  t.after(() => cleanupRun(owner.id));
  updateRun(owner.id, {
    status: 'slot-finding',
    steps: owner.steps.map((step) =>
      step.name === 'find-slot' ? { ...step, status: 'running' } : step,
    ),
  });
  await seedSlotRow(t, slotId, {
    lifecycle: 'busy',
    phase: 'preparing',
    agent: 'orchestrator',
    current_run_id: owner.id,
  });

  await assert.rejects(slotRelease({ slotId, keepWork: true }, noopEmit), /non-terminal run/);
  assert.equal(getRun(owner.id)?.slotId, slotId);
  const result = await slotRelease(
    { slotId, keepWork: true, forceReset: true, expectedRunId: owner.id },
    noopEmit,
  );

  assert.deepEqual(result, { released: true });
  assert.equal(getRun(owner.id)?.slotId, null, 'the released owner lost the slot');
  assert.equal(await readSlotField(slotId, 'current_run_id'), null);
});

test('a retained completion failure keeps its slot until replay or a named discard', async (t) => {
  const { readSlotField } = await import('../../core/index.js');
  const slotId = await fixtureSlot(t, 'retained-completion', 'main');
  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: `PROJ-${Date.now()}-retained-completion`,
    slotId,
  });
  t.after(() => cleanupRun(run.id));
  // A refused COMPLETE prerequisite: terminal `failed`, checkout kept for replay.
  updateRun(run.id, {
    status: 'failed',
    completedAt: new Date().toISOString(),
    steps: [
      {
        name: PipelineSteps.COMPLETE,
        status: 'failed',
        outputs: { gatePrerequisiteRefusal: {} },
      },
    ],
  });
  await seedSlotRow(t, slotId, {
    lifecycle: 'held',
    phase: 'occupied',
    agent: 'idle',
    current_run_id: run.id,
    slot_epoch: 4,
  });

  // The call a QA worker made on its own run before its completion was certified.
  await assert.rejects(
    slotRelease({ slotId, expectedRunId: run.id }, noopEmit),
    new RegExp(`retained by run ${run.id}, whose completion prerequisite failed`),
  );
  await assert.rejects(slotRelease({ slotId, keepWork: true }, noopEmit), /retained by run/);
  // A find-slot replay's restart release, once the run failed that way mid-replay.
  await assert.rejects(
    slotRelease({ slotId, keepWork: true, expectedRunId: run.id }, noopEmit, {
      restartRunId: run.id,
    }),
    /retained by run/,
  );
  assert.equal(await readSlotField(slotId, 'current_run_id'), run.id);
  assert.equal(await readSlotField(slotId, 'phase'), 'occupied', 'the slot was never fenced');
  assert.equal(getRun(run.id)?.slotId, slotId);

  const result = await slotRelease(
    { slotId, keepWork: true, forceReset: true, expectedRunId: run.id },
    noopEmit,
  );
  assert.deepEqual(result, { released: true });
  assert.equal(await readSlotField(slotId, 'current_run_id'), null);
  assert.equal(getRun(run.id)?.slotId, null);
});

test("a replay's epoch-pinned rollback still frees its own claim on a retained run", async (t) => {
  const { readSlotField } = await import('../../core/index.js');
  const slotId = await fixtureSlot(t, 'retained-rollback', 'main');
  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: `PROJ-${Date.now()}-retained-rollback`,
    slotId,
  });
  t.after(() => cleanupRun(run.id));
  updateRun(run.id, {
    status: 'failed',
    completedAt: new Date().toISOString(),
    steps: [
      {
        name: PipelineSteps.COMPLETE,
        status: 'failed',
        outputs: { gatePrerequisiteRefusal: {} },
      },
    ],
  });
  // The replay claimed a free slot at epoch 9, then failed before its engine ran.
  await seedSlotRow(t, slotId, {
    lifecycle: 'busy',
    phase: 'preparing',
    agent: 'orchestrator',
    current_run_id: run.id,
    slot_epoch: 9,
  });

  const result = await slotRelease({ slotId, keepWork: true, expectedRunId: run.id }, noopEmit, {
    expectedSlotEpoch: 9,
  });
  assert.deepEqual(result, { released: true });
  assert.equal(await readSlotField(slotId, 'current_run_id'), null);
});

test('a cancelled run whose slot cleanup was deferred can release that slot by name', async (t) => {
  const { readSlotField } = await import('../../core/index.js');
  const slotId = await fixtureSlot(t, 'cancel-deferred', 'main');
  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: `PROJ-${Date.now()}-cancel-deferred`,
    slotId,
  });
  t.after(() => cleanupRun(run.id));
  // Run 6c5d56fb: run.cancel could not identify the worker pane, so it gave up
  // the slot pointer and held the slot for that run's cleanup.
  const deferred = `Worker dev has no exact pane identity; cleanup deferred. Verify its window, then use farmslot slot release --keep-work ${slotId}`;
  updateRun(run.id, {
    status: 'cancelled',
    completedAt: new Date().toISOString(),
    slotTeardownSkipped: deferred,
  });
  await seedSlotRow(t, slotId, {
    lifecycle: 'held',
    phase: 'occupied',
    agent: 'idle',
    current_run_id: null,
    cleanup_run_id: run.id,
    held_reason: deferred,
    slot_epoch: 3,
  });

  const refused = await slotRelease(
    { slotId, keepWork: true, expectedRunId: 'some-other-run' },
    noopEmit,
  );
  assert.equal(refused.released, false);
  assert.match(refused.reason ?? '', /not run some-other-run/);
  assert.equal(await readSlotField(slotId, 'lifecycle'), 'held', 'refused release left it held');

  const result = await slotRelease({ slotId, keepWork: true, expectedRunId: run.id }, noopEmit);
  assert.deepEqual(result, { released: true });
  assert.equal(await readSlotField(slotId, 'cleanup_run_id'), null);
  assert.equal(await readSlotField(slotId, 'held_reason'), null);
});

test('recipe artifacts exclude publication, parked, held and replay-kept owners', async (t) => {
  const run = createRun({ flowType: 'dev', project: 'example', ticketOrPr: 'PROJ-recipe-owner' });
  t.after(() => cleanupRun(run.id));
  const done: Run = { ...run, status: 'done' };
  assert.equal(canCollectRecipeArtifacts(done), true);
  assert.equal(canCollectRecipeArtifacts(undefined), false);
  for (const status of ['human-gating', 'needs-decision', 'paused', 'preparing'] as const)
    assert.equal(canCollectRecipeArtifacts({ ...done, status }), false, status);
  assert.equal(
    canCollectRecipeArtifacts({ ...done, park: freedGateParkRecord(run.id, 'fixture-slot') }),
    false,
  );
  const replay: Run = {
    ...done,
    status: 'failed',
    steps: [
      { name: PipelineSteps.COMPLETE, status: 'failed', outputs: { gatePrerequisiteRefusal: {} } },
    ],
  };
  assert.equal(canCollectRecipeArtifacts(replay), false);
});

test('slotRelease keeps the local branch for an unstarted unpublished failed run after parking', async (t) => {
  const path = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { loadSlotVars, readSlotField } = await import('../../core/index.js');
  const slotId = await fixtureSlot(t, 'unstarted-park', 'PROJ-5-unstarted');
  const vars = await loadSlotVars(slotId);
  const remote = path.join(path.dirname(vars.remoteRepo), 'origin-unstarted.git');
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(remote, { recursive: true, force: true });
  });
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        vars.remoteRepo,
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.email=t@example.com',
        '-c',
        'user.name=T',
        ...args,
      ],
      { encoding: 'utf8' },
    ).trim();
  const base = git('rev-parse', 'HEAD');
  execFileSync('git', ['clone', '-q', '--bare', vars.remoteRepo, remote]);
  git('remote', 'add', 'origin', remote);
  git('push', '-q', 'origin', `${base}:refs/heads/main`);
  git('fetch', '-q', 'origin');

  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: `PROJ-${Date.now()}-unstarted`,
    slotId,
  });
  t.after(() => cleanupRun(run.id));
  updateRun(run.id, {
    status: 'failed',
    completedAt: new Date().toISOString(),
    branch: 'PROJ-5-unstarted',
    startRef: {
      requestedRef: 'main',
      resolvedSha: base,
      resolvedAt: new Date().toISOString(),
    },
    completionPolicy: 'artifact-only',
  });
  await seedSlotRow(t, slotId, {
    lifecycle: 'held',
    phase: 'occupied',
    agent: 'idle',
    current_run_id: run.id,
  });

  const result = await slotRelease({ slotId, expectedRunId: run.id }, noopEmit);
  assert.equal(result.released, true);
  assert.equal(await readSlotField(slotId, 'lifecycle'), 'ready');
  assert.equal(
    getRun(run.id)?.parkedCommits?.length,
    1,
    'release must record a parking receipt and pass through settleParkedBranch',
  );
  assert.match(
    git('branch', '--list', 'PROJ-5-unstarted'),
    /PROJ-5-unstarted/,
    'unstarted unpublished failed run branch with zero unique commits must be preserved on release',
  );
});

test('releaseCompletedRunSlot reclaims a finished artifact-only run held on cleanup_run_id', async (t) => {
  const { mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const path = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { currentFarmPaths } = await import('@farmslot/protocol/node/farm-paths');
  const { loadSlotVars, readSlotField } = await import('../../core/index.js');
  const { releaseCompletedRunSlot } = await import('../run/lifecycle-control.js');
  const projectName = `release-cleanup-fixture-${process.pid}`;
  const projectDir = path.join(currentFarmPaths('gateway').projects, projectName);
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(
    path.join(projectDir, 'project.json'),
    JSON.stringify({ name: projectName, default_branch: 'main', hooks: {} }),
  );
  t.after(() => rmSync(projectDir, { recursive: true, force: true }));
  const slotId = await fixtureSlot(t, 'cleanup-reentry', 'PROJ-4-artifact', projectName);
  const vars = await loadSlotVars(slotId);
  const remote = path.join(path.dirname(vars.remoteRepo), 'origin-cleanup.git');
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(remote, { recursive: true, force: true });
  });
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        vars.remoteRepo,
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.email=t@example.com',
        '-c',
        'user.name=T',
        ...args,
      ],
      { encoding: 'utf8' },
    ).trim();
  const base = git('rev-parse', 'HEAD');
  execFileSync('git', ['clone', '-q', '--bare', vars.remoteRepo, remote]);
  git('remote', 'add', 'origin', remote);
  git('push', '-q', 'origin', `${base}:refs/heads/main`);
  git('fetch', '-q', 'origin');
  git('commit', '-q', '--allow-empty', '-m', 'artifact-only output');

  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: projectName,
    ticketOrPr: `PROJ-${Date.now()}-artifact-reentry`,
    slotId,
  });
  t.after(() => cleanupRun(run.id));
  updateRun(run.id, {
    status: 'done',
    completedAt: new Date().toISOString(),
    branch: 'PROJ-4-artifact',
    worktreeHeadAtDispatch: base,
    completionPolicy: 'artifact-only',
  });
  await seedSlotRow(t, slotId, {
    lifecycle: 'held',
    phase: 'occupied',
    agent: 'idle',
    current_run_id: null,
    cleanup_run_id: run.id,
    held_reason: 'previous cleanup deferred',
    slot_epoch: 5,
  });

  const result = await releaseCompletedRunSlot(getRun(run.id)!);
  assert.equal(result.released, true);
  assert.equal(await readSlotField(slotId, 'lifecycle'), 'ready');
  assert.equal(await readSlotField(slotId, 'current_run_id'), null);
  assert.equal(await readSlotField(slotId, 'cleanup_run_id'), null);
  assert.equal(await readSlotField(slotId, 'held_reason'), null);
});
