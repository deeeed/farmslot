import assert from 'node:assert/strict';
import fsSync, { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import { DEFAULT_PRESSURE_STALE_AFTER_MS, type FleetStatus, Methods } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { drainNativeWatch, withWatcherClock } from '../core/watch-clock.test-support.js';

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'slot-binding-resources-')));
process.env.NODE_TEST_CONTEXT = '1';
process.env.FARMSLOT_TEST_STATUS_FILE = path.join(root, 'status.json');
process.env.FARMSLOT_POOL_DIR = path.join(root, 'pool');
process.env.FARMSLOT_RUNS_DIR = path.join(root, 'runs');
process.env.FARMSLOT_HOME = path.join(root, 'home');
process.env.FARMSLOT_PROJECTS_DIR = path.join(root, 'projects');
await fs.mkdir(process.env.FARMSLOT_POOL_DIR);
await fs.mkdir(process.env.FARMSLOT_RUNS_DIR);
await fs.mkdir(process.env.FARMSLOT_PROJECTS_DIR);
await fs.mkdir(process.env.FARMSLOT_HOME);
after(() => fs.rm(root, { recursive: true, force: true }));

// Pause a real file read after it captured bytes, without altering the writer.
let holdNextRead: (() => Promise<void>) | undefined;
let statusReads = 0;
let poolReads = 0;
const isPoolFile = (file: unknown) =>
  typeof file === 'string' && file.startsWith(`${process.env.FARMSLOT_POOL_DIR}${path.sep}`);
const readFile = fs.readFile;
mock.module('node:fs/promises', {
  namedExports: {
    ...fs,
    readFile: async (...args: Parameters<typeof fs.readFile>) => {
      const bytes = await readFile(...args);
      if (args[0] === process.env.FARMSLOT_TEST_STATUS_FILE) statusReads++;
      if (isPoolFile(args[0])) poolReads++;
      if (args[0] === process.env.FARMSLOT_TEST_STATUS_FILE && holdNextRead) {
        const hold = holdNextRead;
        holdNextRead = undefined;
        await hold();
      }
      return bytes;
    },
  },
});
const state = await import('../core/state.js');
const { getCachedFleet, loadFleetStatus, NEWEST_FLEET_READS, onStateChange, startFileWatcher } =
  await import('./state.js');
const overlays = await import('./state.js');
const resources = await import('./resource-manager.js');
const {
  markMachineOnline,
  markMachineOffline,
  updateMachineMetrics,
  getMachinePressureHistoryFreshness,
} = await import('./node-health.js');
const { readWithResourceState, resourceRevisions } = await import('../resources/revisions.js');
await import('../runtime/mock-pty.test-support.js');
const { runSlotHistory } = await import('../methods/run/slot-history.js');
const { runForSlot, runRecipeRunsForSlot } = await import('../methods/run/context.js');
const { fleetStatus } = await import('../methods/fleet.js');
const key = { family: 'runs', scope: 'farm' } as const;
const rows = (owner: string | null) => ({ slots: [{ slot: 'proof', current_run_id: owner }] });

test('project catalog writes notify capabilities and retire the owning project vars cache', async (t) => {
  const { loadProjectVars } = await import('../core/config.js');
  const project = 'capability-catalog-proof';
  const directory = path.join(process.env.FARMSLOT_PROJECTS_DIR!, project);
  await fs.mkdir(directory);
  const file = path.join(directory, 'project.json');
  await fs.writeFile(file, JSON.stringify({ name: project, default_branch: 'before' }));
  assert.equal((await loadProjectVars(project)).projectJson.default_branch, 'before');
  const key = { family: 'capabilities' } as const;
  const before = resourceRevisions.revision(key);
  await withWatcherClock(t, async () => {
    const watcher = startFileWatcher();
    t.after(() => watcher.close());
    await watcher.ready;
    return watcher;
  });
  await drainNativeWatch(t, directory);
  await fs.writeFile(file, JSON.stringify({ name: project, default_branch: 'after' }));
  const deadline = Date.now() + 3000;
  while (resourceRevisions.revision(key) === before) {
    assert(Date.now() < deadline, 'A catalog file change must notify without a read or TTL expiry');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal((await loadProjectVars(project)).projectJson.default_branch, 'after');
  const changed = resourceRevisions.revision(key);
  await fs.unlink(file);
  while (resourceRevisions.revision(key) === changed) {
    assert(Date.now() < deadline, 'A removed catalog must notify its readers');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await assert.rejects(loadProjectVars(project), /Project config not found/);
  const runtimeDirectory = path.join(process.env.FARMSLOT_HOME!, 'sources', 'runtime-settings');
  await fs.mkdir(runtimeDirectory, { recursive: true });
  const beforeRuntime = resourceRevisions.revision(key);
  await fs.writeFile(path.join(runtimeDirectory, `${project}.json`), '{}');
  const runtimeDeadline = Date.now() + 3000;
  while (resourceRevisions.revision(key) === beforeRuntime) {
    assert(
      Date.now() < runtimeDeadline,
      'New runtime settings must notify after their directory is created',
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
});

test('overlay writers invalidate current slot facts and cached fleet without changing run bindings', async () => {
  await state.rewriteStatusFile(() => ({
    slots: [{ slot: 'proof', project: 'overlay-project', machine: 'overlay-node', branch: 'base' }],
  }));
  await loadFleetStatus(false, true);
  const detail = { family: 'slot', slotId: 'proof' } as const;
  const collection = { family: 'slots', scope: 'farm' } as const;
  const beforeRuns = resourceRevisions.revision(key);
  const prHealth = {
    pr: 1,
    conflict: false,
    ciPassed: 1,
    ciFailed: 1,
    ciPending: 0,
    ciTotal: 2,
    updatedAt: '2026-10-23T00:00:00Z',
  };
  const cases = [
    {
      set: () => overlays.setTaskProgressOverlay('proof', 'Validate', 2, 5),
      clear: () => overlays.clearTaskProgressOverlay('proof'),
      field: 'taskPhase' as const,
      expected: 'Validate 2/5',
    },
    {
      set: () => overlays.setPrHealthOverlay('proof', prHealth),
      clear: () => overlays.clearPrHealthOverlay('proof'),
      field: 'prHealth' as const,
      expected: prHealth,
    },
    {
      set: () => overlays.setBranchOverlay('proof', 'changed'),
      clear: () => overlays.clearBranchOverlay('proof'),
      field: 'branch' as const,
      expected: 'changed',
    },
  ];
  for (const entry of cases) {
    const before = resourceRevisions.revision(detail);
    const beforeCollection = resourceRevisions.revision(collection);
    const prior = (await loadFleetStatus(false, true)).slots[0][entry.field];
    entry.set();
    assert.equal(resourceRevisions.revision(detail), before + 1);
    assert.equal(resourceRevisions.revision(collection), beforeCollection + 1);
    assert.deepEqual(getCachedFleet()?.slots[0][entry.field], entry.expected);
    assert.deepEqual((await loadFleetStatus(false, true)).slots[0][entry.field], entry.expected);
    entry.set();
    assert.equal(resourceRevisions.revision(detail), before + 1, 'Identical overlay stays quiet');
    entry.clear();
    assert.equal(resourceRevisions.revision(detail), before + 2);
    assert.deepEqual((await loadFleetStatus(false, true)).slots[0][entry.field], prior);
    entry.clear();
    assert.equal(resourceRevisions.revision(detail), before + 2, 'Absent removal stays quiet');
  }
  for (const key of [
    { family: 'slots', scope: 'farm', project: 'overlay-project' },
    { family: 'slots', scope: 'farm', nodeId: 'overlay-node' },
  ] as const)
    assert(resourceRevisions.revision(key) >= 6);
  assert.equal(resourceRevisions.revision(key), beforeRuns);
});

test('PR overlay comparisons retain scalar facts when the caller reuses its object', async () => {
  await state.rewriteStatusFile(() => rows(null));
  const health = {
    pr: 1,
    conflict: false,
    ciPassed: 1,
    ciFailed: 0,
    ciPending: 0,
    ciTotal: 1,
    updatedAt: '2026-10-23T00:00:00Z',
  };
  overlays.setPrHealthOverlay('proof', health);
  const before = resourceRevisions.revision({ family: 'slot', slotId: 'proof' });
  health.ciFailed = 1;
  assert.equal((await loadFleetStatus(false, true)).slots[0].prHealth?.ciFailed, 0);
  overlays.setPrHealthOverlay('proof', health);
  assert.equal(resourceRevisions.revision({ family: 'slot', slotId: 'proof' }), before + 1);
  assert.equal((await loadFleetStatus(false, true)).slots[0].prHealth?.ciFailed, 1);
  overlays.setPrHealthOverlay('proof', undefined);
});

test('an overlay write fences an older in-flight status-file observation', async () => {
  // An outside version, so the fleet load below reads the file (a gateway commit is served
  // from memory).
  await fs.writeFile(
    state.statusFile,
    JSON.stringify({ slots: [{ slot: 'proof', branch: 'disk' }] }),
  );
  await loadFleetStatus(false, true);
  let captured!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    captured = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  holdNextRead = () => {
    captured();
    return gate;
  };
  const slow = loadFleetStatus(true, true);
  await ready;
  try {
    overlays.setBranchOverlay('proof', 'overlay');
    assert.equal(getCachedFleet()?.slots[0].branch, 'overlay');
    await fs.writeFile(
      state.statusFile,
      JSON.stringify({ slots: [{ slot: 'proof', branch: 'new-disk' }] }),
    );
    await loadFleetStatus(true, true);
    release();
    await slow;
    overlays.clearBranchOverlay('proof');
    assert.equal(getCachedFleet()?.slots[0].branch, 'new-disk');
  } finally {
    release();
    overlays.clearBranchOverlay('proof');
  }
});

test('node observations invalidate scoped fleet facts after writes and refresh cached host load', async () => {
  const machine = 'resource-health-node';
  await state.rewriteStatusFile(() => ({
    slots: [{ slot: 'proof', machine, project: 'health-project' }],
  }));
  await loadFleetStatus(false, true);
  const node = { family: 'node', nodeId: machine } as const;
  const pressure = { family: 'pressure', nodeId: machine } as const;
  const slot = { family: 'slot', slotId: 'proof' } as const;
  const beforeRuns = resourceRevisions.revision(key);
  markMachineOnline(machine);
  assert.equal(resourceRevisions.revision(node), 1);
  const beforeSlot = resourceRevisions.revision(slot);
  markMachineOnline(machine);
  assert.equal(resourceRevisions.revision(node), 1, 'Identical connection stays quiet');
  const metrics = {
    cpuPercent: 20,
    memoryPercent: 30,
    memoryUsedGb: 3,
    memoryTotalGb: 10,
    diskPercent: 40,
    loadAvg1: 1,
    loadAvg5: 1,
    collectedAt: new Date().toISOString(),
  };
  updateMachineMetrics(machine, metrics);
  assert.equal(resourceRevisions.revision(node), 2);
  // Host load is the machine's: its sample advances the machine and the fleet keys, no slot.
  assert.equal(resourceRevisions.revision(slot), beforeSlot);
  assert.equal(getCachedFleet()?.slots[0].hostLoad?.cpuPercent, 20);
  assert.equal((await loadFleetStatus(false, true)).slots[0].hostLoad?.memoryPercent, 30);
  const beforePressure = resourceRevisions.revision(pressure);
  updateMachineMetrics(machine, { ...metrics });
  assert.equal(resourceRevisions.revision(node), 2, 'An identical sample stays quiet');
  assert.equal(resourceRevisions.revision(pressure), beforePressure);
  markMachineOffline(machine);
  assert.equal(resourceRevisions.revision(node), 3);
  assert.equal(getCachedFleet()?.slots[0].hostLoad?.headroom, 'red');
  markMachineOffline(machine);
  assert.equal(resourceRevisions.revision(node), 3, 'An identical disconnect stays quiet');
  for (const key of [
    { family: 'slots', scope: 'farm' },
    { family: 'slots', scope: 'farm', nodeId: machine },
    { family: 'slots', scope: 'farm', project: 'health-project' },
  ] as const)
    assert(resourceRevisions.revision(key) > 0);
  assert.equal(resourceRevisions.revision(key), beforeRuns);
});

test('pressure readers invalidate when the last sample becomes stale without another node write', (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const machine = 'pressure-deadline-node';
  updateMachineMetrics(machine, {
    cpuPercent: 20,
    memoryPercent: 30,
    memoryUsedGb: 3,
    memoryTotalGb: 10,
    diskPercent: 40,
    loadAvg1: 1,
    loadAvg5: 1,
    collectedAt: new Date(now).toISOString(),
  });
  const key = { family: 'pressure', nodeId: machine } as const;
  const before = resourceRevisions.revision(key);
  t.mock.timers.tick(DEFAULT_PRESSURE_STALE_AFTER_MS);
  assert.equal(getMachinePressureHistoryFreshness(machine).stale, false);
  assert.equal(resourceRevisions.revision(key), before);
  t.mock.timers.tick(1);
  assert.equal(getMachinePressureHistoryFreshness(machine).stale, true);
  assert.equal(resourceRevisions.revision(key), before + 1);
});

test('resource observations invalidate slot facts and keep cached fleet rollups current', async () => {
  const slotId = 'resource-proof';
  const machine = 'resource-proof-node';
  await state.rewriteStatusFile(() => ({
    slots: [{ slot: slotId, machine, project: 'resource-project', current_run_id: 'owner' }],
  }));
  await loadFleetStatus(false, true);
  const detail = { family: 'slot', slotId } as const;
  const beforeRun = resourceRevisions.revision(key);
  let revision = resourceRevisions.revision(detail);
  resources.setCachedResourceStatus(slotId, 'primary', 'running', { broadcast: false });
  assert(resourceRevisions.revision(detail) > revision);
  assert.equal(getCachedFleet()?.slots[0].resourceRollup, 'coherent');
  revision = resourceRevisions.revision(detail);
  resources.setCachedResourceStatus(slotId, 'primary', 'running', { broadcast: false });
  assert.equal(resourceRevisions.revision(detail), revision);
  resources.setCachedResourceStatus(slotId, 'secondary', 'stopped', { broadcast: false });
  assert.equal((await loadFleetStatus(false, true)).slots[0].resourceRollup, 'partial');
  const payload = {
    machine,
    slotId,
    resourceId: 'primary',
    status: 'running',
    pid: 123,
    at: '2026-10-23T00:00:00Z',
    meta: { slotId, runId: 'former', startedAt: '2026-10-23T00:00:00Z' },
  };
  resources.handleNodeResourceChanged(payload);
  assert.equal(getCachedFleet()?.slots[0].resourceRollup, 'stale');
  revision = resourceRevisions.revision(detail);
  resources.handleNodeResourceChanged(payload);
  assert.equal(
    resourceRevisions.revision(detail),
    revision,
    'An identical observation stays quiet',
  );
  resources.handleNodeResourceChanged({ ...payload, meta: { ...payload.meta, runId: 'owner' } });
  resources.setCachedResourceStatus(slotId, 'secondary', 'running', { broadcast: false });
  assert.equal(getCachedFleet()?.slots[0].resourceRollup, 'coherent');
  revision = resourceRevisions.revision(detail);
  resources.deleteActiveResource(slotId, 'primary');
  assert(resourceRevisions.revision(detail) > revision);
  await resources.clearMachineResourceStatus(machine);
  assert.equal(getCachedFleet()?.slots[0].resourceRollup, 'none');
  revision = resourceRevisions.revision(detail);
  await resources.clearMachineResourceStatus(machine);
  assert.equal(resourceRevisions.revision(detail), revision, 'Repeated clear stays quiet');
  assert.equal(resourceRevisions.revision(key), beforeRun);
  assert(
    resourceRevisions.revision({ family: 'slots', scope: 'farm', project: 'resource-project' }) > 0,
  );
  assert(resourceRevisions.revision({ family: 'slots', scope: 'farm', nodeId: machine }) > 0);
});

test('a fallback read cannot cache an empty fleet that hides source failure from strict readers', async () => {
  await state.rewriteStatusFile(() => ({
    checked_at: new Date().toISOString(),
    slots: [{ slot: 'proof' }],
  }));
  await fs.writeFile(state.statusFile, '{bad');
  assert.equal((await loadFleetStatus(true)).slots.length, 0);
  assert.equal(getCachedFleet(), null);
  await assert.rejects(() => fleetStatus(), SyntaxError);
  await state.rewriteStatusFile(() => ({
    checked_at: new Date().toISOString(),
    slots: [{ slot: 'proof' }],
  }));
  assert.equal((await fleetStatus()).fleet.slots[0].slot, 'proof');
});

test(
  'pool removal and recovery invalidate retained slot projections without a status-file write',
  { timeout: 8000 },
  async (t) => {
    const pool = path.join(process.env.FARMSLOT_POOL_DIR!, 'freshness-proof.json');
    const content = JSON.stringify({
      schema_version: 2,
      machine: 'proof-node',
      host: 'localhost',
      project: 'proof-project',
      platform: 'cli',
      slots: [{ id: 'proof', repo: path.join(root, 'repo'), enabled: true, mode: 'dispatch' }],
    });
    await fs.writeFile(pool, content);
    await state.rewriteStatusFile(() => ({
      checked_at: new Date().toISOString(),
      slots: [
        { slot: 'proof', machine: 'proof-node', project: 'proof-project', dispatchable: true },
      ],
    }));
    const source = await fs.readFile(state.statusFile);
    const first = await loadFleetStatus(true, true);
    assert.equal(first.slots[0].missingFromPool, undefined);
    const detail = { family: 'slot', slotId: 'proof' } as const;
    const before = resourceRevisions.revision(detail);
    const beforeRuns = resourceRevisions.revision(key);
    const watcher = await withWatcherClock(t, async () => {
      const watcher = startFileWatcher();
      t.after(() => watcher.close());
      await watcher.ready;
      return watcher;
    });
    await drainNativeWatch(t, process.env.FARMSLOT_POOL_DIR!);
    await fs.unlink(pool);
    const deadline = Date.now() + 4500;
    while (resourceRevisions.revision(detail) === before) {
      assert(Date.now() < deadline, 'Pool watcher must notify without a forced status read');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(getCachedFleet()?.slots[0].missingFromPool, true);
    await watcher.close();
    assert.equal((await loadFleetStatus(true, true)).slots[0].missingFromPool, true);
    assert(resourceRevisions.revision(detail) > before);
    await fs.writeFile(pool, content);
    assert.equal((await loadFleetStatus(true, true)).slots[0].missingFromPool, undefined);
    assert.equal(resourceRevisions.revision(key), beforeRuns);
    assert.deepEqual(await fs.readFile(state.statusFile), source);
    await fs.unlink(pool);
  },
);

test('every serialized binding writer publishes only after the committed file is readable', async () => {
  await state.rewriteStatusFile(() => rows(null));
  markMachineOnline('proof-machine');
  let lastCommit: unknown;
  state.onStatusCommit((snapshot) => {
    assert.deepEqual(JSON.parse(readFileSync(state.statusFile, 'utf8')), snapshot);
    lastCommit = snapshot;
  });
  const writers: Array<[() => Promise<unknown>, string | null]> = [
    [() => state.updateSlotStatus('proof', { current_run_id: 'direct' }), 'direct'],
    [() => state.updateSlotStatusIf('proof', () => true, { current_run_id: 'cas' }), 'cas'],
    [() => state.claimSlotStatusIf('proof', () => true, { current_run_id: 'claim' }), 'claim'],
    [() => state.markSlotStatusIf('proof', () => true, { current_run_id: 'mark' }), 'mark'],
    [
      () =>
        state.transitionSlotStatus('proof', () => ({ fields: { current_run_id: 'transition' } })),
      'transition',
    ],
    [() => state.resetSlotIf('proof', () => true), null],
    [() => state.updateSlotStatus('proof', { current_run_id: 'reset' }), 'reset'],
    [() => state.resetSlot('proof'), null],
    [() => state.rewriteStatusFile(() => rows('rewrite')), 'rewrite'],
  ];
  for (const [write, expected] of writers) {
    await loadFleetStatus();
    const revision = resourceRevisions.revision(key);
    await write();
    assert.equal(resourceRevisions.revision(key), revision + 1);
    assert.equal(getCachedFleet(), null, 'A new revision cannot return the old cached pointer');
    assert.deepEqual(lastCommit && Reflect.get(lastCommit, 'slots')?.[0]?.current_run_id, expected);
    const fleet = await loadFleetStatus();
    assert.equal(fleet.slots[0].currentRunId, expected);
    assert(fleet.machines?.some((machine) => machine.machine === 'proof-machine'));
    assert.equal(resourceRevisions.revision(key), revision + 1, 'Read-back must not publish twice');
  }
});

test('refused, missing, identical and unrelated writes do not invalidate run readers', async () => {
  await state.rewriteStatusFile(() => rows('unchanged'));
  const revision = resourceRevisions.revision(key);
  await state.updateSlotStatus('missing', { current_run_id: 'other' });
  assert.equal(
    await state.updateSlotStatusIf('proof', () => false, { current_run_id: 'other' }),
    false,
  );
  assert.equal((await state.claimSlotStatusIf('proof', () => false, {})).claimed, false);
  assert.equal((await state.markSlotStatusIf('proof', () => false, {})).applied, false);
  assert.equal((await state.transitionSlotStatus('proof', () => null)).applied, false);
  await state.updateSlotStatus('proof', { current_run_id: 'unchanged', lifecycle: 'busy' });
  await state.rewriteStatusFile(() => rows('unchanged'));
  await loadFleetStatus(true, true);
  assert.equal(resourceRevisions.revision(key), revision);
});

test('committed slot facts advance detail and collection reads while retaining the same run binding', async () => {
  await state.rewriteStatusFile(() => ({
    slots: [
      {
        slot: 'proof',
        current_run_id: 'same-run',
        lifecycle: 'ready',
        branch: 'before',
        project: 'before-project',
        machine: 'before-node',
      },
    ],
  }));
  const slots = { family: 'slots', scope: 'farm' } as const;
  const detail = { family: 'slot', slotId: 'proof' } as const;
  const before = resourceRevisions.revision(slots);
  const beforeDetail = resourceRevisions.revision(detail);
  const beforeRun = resourceRevisions.revision(key);
  await state.updateSlotStatus('proof', { lifecycle: 'held', branch: 'after' });
  assert.equal(resourceRevisions.revision(slots), before + 1);
  assert.equal(resourceRevisions.revision(detail), beforeDetail + 1);
  assert.equal(resourceRevisions.revision(key), beforeRun);
  const current = await loadFleetStatus(false, true);
  assert.equal(current.slots[0].branch, 'after');
  assert.equal(current.slots[0].currentRunId, 'same-run');
  await state.updateSlotStatus('proof', { lifecycle: 'held', branch: 'after' });
  assert.equal(resourceRevisions.revision(slots), before + 1);
  await state.updateSlotStatusIf('proof', () => true, {
    project: 'after-project',
    machine: 'after-node',
  });
  for (const project of ['before-project', 'after-project'])
    assert(resourceRevisions.revision({ family: 'slots', scope: 'farm', project }) > 0);
  for (const nodeId of ['before-node', 'after-node'])
    assert(resourceRevisions.revision({ family: 'slots', scope: 'farm', nodeId }) > 0);
  assert.equal(resourceRevisions.revision(key), beforeRun);
});

test('a slow pre-commit read cannot restore an old cached binding or advance it again', async () => {
  // An outside version, so the slow load reads the file (a gateway commit is served from memory).
  await fs.writeFile(state.statusFile, JSON.stringify(rows('before')));
  let captured!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    captured = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  holdNextRead = () => {
    captured();
    return gate;
  };
  const slow = readWithResourceState(
    resourceQuery(Methods.RUN_SLOT_HISTORY, { slotId: 'proof' }).dependencies,
    () => loadFleetStatus(true, true),
  );
  await ready;
  try {
    await state.updateSlotStatus('proof', { current_run_id: 'after' });
    const current = await loadFleetStatus(true, true);
    const revision = resourceRevisions.revision(key);
    release();
    const old = await slow;
    assert.equal(old.payload.slots[0].currentRunId, 'before');
    assert(
      old.resourceState.dependencies.find(({ key }) => key.family === 'runs')!.revision < revision,
    );
    assert.equal(getCachedFleet()?.slots[0].currentRunId, 'after');
    assert.equal(current.slots[0].currentRunId, 'after');
    assert.equal(resourceRevisions.revision(key), revision);
  } finally {
    release();
  }
});

test('strict run projections expose corrupt and absent status, then recover without a run write', async () => {
  await state.rewriteStatusFile(() => rows('retained'));
  const revision = resourceRevisions.revision(key);
  await fs.writeFile(state.statusFile, '{corrupt');
  for (const read of [
    () => runSlotHistory({ slotId: 'proof' }),
    () => runForSlot({ slotId: 'proof' }),
    () => runRecipeRunsForSlot({ slotId: 'proof' }),
  ])
    await assert.rejects(read, SyntaxError);
  assert.equal(resourceRevisions.revision(key), revision + 1);
  assert.equal(getCachedFleet(), null);
  await fs.unlink(state.statusFile);
  await assert.rejects(() => runSlotHistory({ slotId: 'proof' }), { code: 'ENOENT' });
  assert.equal(resourceRevisions.revision(key), revision + 1);
  await state.rewriteStatusFile(() => rows('retained'));
  assert.equal(resourceRevisions.revision(key), revision + 2);
  assert.equal((await runSlotHistory({ slotId: 'proof' })).slotExists, true);
});

test(
  'filesystem observations cover external pointer writes, removal and recreation',
  { timeout: 5000 },
  async (t) => {
    await state.rewriteStatusFile(() => rows('watch-before'));
    await loadFleetStatus(true, true);
    overlays.setBranchOverlay('proof', 'retained-watch-branch');
    overlays.setTaskProgressOverlay('proof', 'Verify', 1, 2);
    resources.setCachedResourceStatus('proof', 'watch-resource', 'running', { broadcast: false });
    await withWatcherClock(t, async () => {
      const watcher = startFileWatcher();
      t.after(() => watcher.close());
      await watcher.ready;
      return watcher;
    });
    await drainNativeWatch(t, path.dirname(state.statusFile));
    t.diagnostic('Both filesystem watchers are ready');
    let receiver: ((fleet: FleetStatus) => void) | undefined;
    onStateChange((fleet) => receiver?.(fleet));
    // A timed-out run must not leave its asserting receiver on later tests' broadcasts.
    t.after(() => {
      receiver = undefined;
    });
    const observe = async (write: () => Promise<void>, expected: string | null) => {
      const seen = new Promise<void>((resolve) => {
        receiver = (fleet) => {
          if (fleet.slots.length) {
            assert.equal(fleet.slots[0].branch, 'retained-watch-branch');
            assert.equal(fleet.slots[0].taskPhase, 'Verify 1/2');
            assert.equal(fleet.slots[0].resourceRollup, 'coherent');
          }
          if ((fleet.slots[0]?.currentRunId ?? null) === expected) resolve();
        };
      });
      const revision = resourceRevisions.revision(key);
      await write();
      await seen;
      t.diagnostic(`Observed external binding ${expected}`);
      assert.equal(resourceRevisions.revision(key), revision + 1);
      receiver = undefined;
    };
    await observe(
      () => fs.writeFile(state.statusFile, JSON.stringify(rows('watch-after'))),
      'watch-after',
    );
    await observe(() => fs.unlink(state.statusFile), null);
    await observe(
      () => fs.writeFile(state.statusFile, JSON.stringify(rows('watch-after'))),
      'watch-after',
    );
    const before = resourceRevisions.revision(key);
    await loadFleetStatus(true, true);
    assert.equal(resourceRevisions.revision(key), before);
    overlays.clearBranchOverlay('proof');
    overlays.clearTaskProgressOverlay('proof');
    resources.setCachedResourceStatus('proof', 'watch-resource', 'unknown', { broadcast: false });
  },
);

/** Hold the next status-file read after it captured its bytes, until released. */
function holdStatusRead() {
  let captured!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    captured = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  holdNextRead = () => {
    captured();
    return gate;
  };
  let heldYet = false;
  void ready.then(() => {
    heldYet = true;
  });
  const held = Promise.race([
    ready,
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error('no status file read was held')), 3000).unref(),
    ),
  ]);
  return { held, release, captured: () => heldYet };
}

test('broadcast reads share one loop, and a call during it gets the newer fleet', async () => {
  await fs.writeFile(state.statusFile, JSON.stringify(rows('older')));
  await loadFleetStatus(true, true);
  const hold = holdStatusRead();
  try {
    const first = loadFleetStatus(true, false, { newest: true });
    await hold.held;
    await fs.writeFile(state.statusFile, JSON.stringify(rows('newer')));
    const reads = statusReads;
    // A broadcaster arriving while the loop reads joins it instead of overtaking it.
    const second = loadFleetStatus(true, false, { newest: true });
    hold.release();
    const [one, two] = await Promise.all([first, second]);
    assert.equal(one.slots[0].currentRunId, 'newer');
    assert.equal(two.slots[0].currentRunId, 'newer');
    assert.equal(statusReads, reads + 1, 'the joined call costs one more read, not a race');
    assert.equal(getCachedFleet()?.slots[0].currentRunId, 'newer');
  } finally {
    holdNextRead = undefined;
    hold.release();
  }
});

test('a broadcast read loop overtaken on every read still resolves after a bounded number', async () => {
  await fs.writeFile(state.statusFile, JSON.stringify(rows('busy')));
  await loadFleetStatus(true, true);
  const reads = statusReads;
  let rounds = 0;
  let late: Promise<FleetStatus> | undefined;
  // An overlay change during every read overtakes it, as sustained commits would. During
  // the capped last read, which already took its bytes, a final write lands and its
  // broadcaster asks for the fleet.
  const overtake = async () => {
    rounds++;
    overlays.setBranchOverlay('proof', `busy-${rounds}`);
    if (rounds < NEWEST_FLEET_READS) holdNextRead = overtake;
    else {
      await fs.writeFile(state.statusFile, JSON.stringify(rows('final')));
      late = loadFleetStatus(true, false, { newest: true });
    }
  };
  holdNextRead = overtake;
  try {
    const fleet = await loadFleetStatus(true, false, { newest: true });
    assert.equal(fleet.slots[0].currentRunId, 'busy');
    assert.equal(statusReads - reads, NEWEST_FLEET_READS, 'the loop stops at its read cap');
    // The late broadcaster is not handed the capped read's older bytes.
    assert.equal((await late!).slots[0].currentRunId, 'final');
    assert.equal(statusReads - reads, NEWEST_FLEET_READS + 1, 'one fresh read after the cap');
    await assert.rejects(
      loadFleetStatus(true, true, { newest: true }),
      /non-strict broadcast read/,
    );
  } finally {
    holdNextRead = undefined;
    overlays.clearBranchOverlay('proof');
  }
});

test('a watcher read overtaken by a newer write never hands handlers its older fleet', async (t) => {
  await fs.writeFile(state.statusFile, JSON.stringify(rows('older')));
  await loadFleetStatus(true, true);
  await withWatcherClock(t, async () => {
    const watcher = startFileWatcher();
    t.after(() => watcher.close());
    await watcher.ready;
    return watcher;
  });
  const owners: (string | null)[] = [];
  let listening = true;
  t.after(() => {
    listening = false;
  });
  onStateChange((fleet) => {
    if (listening) owners.push(fleet.slots[0]?.currentRunId ?? null);
  });
  const hold = holdStatusRead();
  try {
    // The watcher's read of the first write captures its bytes, then waits. Meanwhile a
    // second write lands and another broadcaster (as the slot-update hook does) reads it.
    // macOS can deliver a watch event late or drop it: write again until the watcher reads.
    for (let attempt = 0; attempt < 30 && !hold.captured(); attempt++) {
      if (attempt % 5 === 0) await fs.writeFile(state.statusFile, JSON.stringify(rows('first')));
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await hold.held;
    await fs.writeFile(state.statusFile, JSON.stringify(rows('second')));
    const broadcaster = loadFleetStatus(true, false, { newest: true });
    hold.release();
    assert.equal((await broadcaster).slots[0].currentRunId, 'second');
    for (let attempt = 0; attempt < 300 && owners.length === 0; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    // The watcher's own read was overtaken; what it broadcasts must be the newer fleet.
    assert.equal(
      owners[0],
      'second',
      `the watcher broadcasts the newer fleet: ${JSON.stringify(owners)}`,
    );
    assert.ok(
      !owners.includes('first'),
      `the overtaken read is never broadcast: ${JSON.stringify(owners)}`,
    );
    assert.equal(getCachedFleet()?.slots[0].currentRunId, 'second');
  } finally {
    holdNextRead = undefined;
    hold.release();
  }
});

test('fleet reads after a gateway commit read neither the status file nor unchanged pools; an outside write wins', async (t) => {
  const poolFile = path.join(process.env.FARMSLOT_POOL_DIR!, 'commit-proof.json');
  await fs.writeFile(
    poolFile,
    JSON.stringify({
      machine: 'commit-proof',
      host: 'commit-proof.example',
      slots: [{ id: 'proof' }],
    }),
  );
  t.after(() => fs.rm(poolFile, { force: true }));
  // Settle the new pool file's stamp so the cache may trust it (see isRacyStamp).
  const settledAt = Date.now() + 10_000;
  t.mock.method(Date, 'now', () => settledAt);
  const readFileSyncReal = fsSync.readFileSync;
  t.mock.method(fsSync, 'readFileSync', (...args: Parameters<typeof fsSync.readFileSync>) => {
    if (isPoolFile(args[0])) poolReads++;
    return readFileSyncReal(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const owner = async () => (await loadFleetStatus(true, true)).slots[0]?.currentRunId ?? null;

  await state.rewriteStatusFile(() => rows('gateway-1'));
  assert.equal(await owner(), 'gateway-1');
  // The writer's own read-modify-write still reads the file; the fleet read after it must not.
  await state.updateSlotStatus('proof', { current_run_id: 'gateway-2' });
  statusReads = 0;
  poolReads = 0;
  assert.equal(await owner(), 'gateway-2');
  assert.equal(poolReads, 0, 'unchanged pools come from the stat-checked cache');
  assert.equal(statusReads, 0, 'the gateway commit is served from memory');

  // An outside replace after the commit is newer: it is read, never shadowed by the snapshot.
  const outside = `${state.statusFile}.outside`;
  await fs.writeFile(outside, JSON.stringify(rows('outside-replace')));
  await fs.rename(outside, state.statusFile);
  assert.equal(await owner(), 'outside-replace');
  assert.equal(statusReads, 1);
  // So is an in-place edit, which keeps the inode.
  await state.updateSlotStatus('proof', { current_run_id: 'gateway-3' });
  await fs.writeFile(state.statusFile, JSON.stringify(rows('outside-edit')));
  assert.equal(await owner(), 'outside-edit');
  // A later gateway commit is again the newest version.
  await state.updateSlotStatus('proof', { current_run_id: 'gateway-4' });
  statusReads = 0;
  assert.equal(await owner(), 'gateway-4');
  assert.equal(statusReads, 0);
});

test('an unreadable pool file is skipped without hiding the other pools', async () => {
  const directory = await fs.mkdtemp(path.join(root, 'pool-isolation-'));
  await fs.writeFile(
    path.join(directory, 'healthy.json'),
    JSON.stringify({ machine: 'healthy', host: 'healthy.example', slots: [{ id: 'healthy-1' }] }),
  );
  const broken = path.join(directory, 'broken.json');
  await fs.writeFile(broken, JSON.stringify({ machine: 'broken', slots: [{ id: 'broken-1' }] }));
  await fs.chmod(broken, 0o000);
  try {
    const pools = await overlays.loadPoolConfigs(directory);
    assert.deepEqual(
      pools.map((pool) => pool.machine),
      ['healthy'],
    );
  } finally {
    await fs.chmod(broken, 0o600);
  }
});
