import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, mock, test } from 'node:test';

import {
  cancelledRunHoldReason,
  cancelledRunSlotHold,
  releaseCancelledRunSlot,
  type ResourceDefinition,
  type Run,
} from '@farmslot/protocol';

import { TMUX_FIELD_SEPARATOR } from '../../core/tmux-fields.js';
import { IDLE_STATE_MARKER } from '../../prepare/idle-state.js';

const runRoot = mkdtempSync(path.join(tmpdir(), 'release-owner-runs-'));
process.env.FARMSLOT_RUNS_DIR = runRoot;
process.env.FARMSLOT_HOME = path.join(runRoot, 'home');
mkdirSync(process.env.FARMSLOT_HOME);
after(() => rmSync(runRoot, { recursive: true, force: true }));

// slotRelease is driven through a faked slot exec layer and slot row: no tmux,
// shell or process is touched. Real namespaces are spread into each mock, and
// each one is loaded only after the mocks before it, so its graph sees them.
const SLOT_ID = 'macpro-mm-1';
const IDENTITY = '/slot/.agent/preflight.identity';

let fixtureRuns: Run[] = [];
let slotRow: Record<string, unknown>;
let recycleStartsRuntime = false;
let ownedSupport = false;
let recycledRuntime: ChildProcess | undefined;
let events: string[];
let reapFails: boolean;
let runnerCleanupBlocker: string | null = null;
let finalRetentionError: Error | null = null;
let emitted: Array<{ event: string; payload: Record<string, unknown> }>;
let claimBeforeMark = false;
let markerWrites = 0;
let claimDuringPaneProbe = false;
let claimAfterTaskClean = false;
let hasMirrorArtifacts = false;
let retainFailure = false;
/** The index wait, counted from 1, from which another Git process keeps the lock. */
let indexLockedFrom = Infinity;
let indexWaits = 0;
let indexUnreadable = false;
let claimAfterReap = false;
let cdpPort: string | undefined;
/** Set on a slot with an iOS simulator: what the agent-device claim program answers. */
let claimResult: Record<string, unknown> | undefined;
/** The slot's project resources, the ids whose health hook still answers, and borrowed devices. */
let resources: Record<string, ResourceDefinition> = {};
let stillHealthy = new Set<string>();
let borrowedDevice = false;
let healthyAfterRecycle: string | undefined;
/** The browser session a cancelled run left on the slot's CDP port: pid -> survives SIGKILL. */
let browserSession: Map<number, boolean>;
/** Every slot command, to show what a release ran (and that it never asked who uses the checkout). */
let slotCommands: string[];

const STARTED = 'Sun Oct 18 08:48:13 2026';
const BROWSER_ARGS: Record<number, string> = {
  11425:
    'node /pins/console-tail.mjs --cdp-port 9542 --extension-log /slot/temp/runtime/console.log',
  20419:
    'Google Chrome for Testing --remote-debugging-port=9542 --user-data-dir=/slot/temp/profile',
};

const ok = (stdout = '') => ({ stdout, stderr: '', exitCode: 0 });
const applies = (
  predicate: (slot: Record<string, unknown>) => boolean,
  fields: Record<string, unknown>,
) => {
  if (!predicate(slotRow)) return false;
  slotRow = { ...slotRow, ...fields };
  return true;
};

const execForTest = async (_vars: unknown, cmd: string) => {
  slotCommands.push(cmd);
  if (cmd.includes('config --local --get-all farmslot.blindRun')) return { ...ok(), exitCode: 1 };
  if (cmd.includes('// agent-device ownership claims')) {
    events.push('device-claims');
    return ok(`FARMSLOT_NODE_PROGRAM_RESULT ${JSON.stringify(claimResult)}\n`);
  }
  if (cmd.includes('FARMSLOT_OWNED_PATH_CLEANUP')) {
    events.push('owned-support');
    return ok(JSON.stringify({ removed: ['CLAUDE.local.md'] }));
  }
  if (cmd === '__proof_runtime__') {
    recycledRuntime = spawn(
      process.execPath,
      ['-e', 'require("node:fs").watch(process.argv[1], () => {})', runRoot],
      { stdio: 'ignore' },
    );
    await once(recycledRuntime, 'spawn');
    if (healthyAfterRecycle) stillHealthy.add(healthyAfterRecycle);
    return ok();
  }
  // An editor with the checkout open (macwork-mmt-1, Cursor 44809, 10-19).
  if (cmd.startsWith('lsof -a -d cwd')) return ok('p44809\nn/slot\n');
  if (cmd.includes('git rev-parse HEAD 2>/dev/null')) return ok('5d0c1a7e\n2\n');
  if (cmd.startsWith(': farmslot-runner-daemon-census'))
    return ok('--records--\n{"home":"/slot-runtime","records":[]}');
  if (cmd.startsWith(': farmslot-browser-session-census')) {
    const pids = [...browserSession.keys()];
    return ok(
      [
        ...pids.map((pid) => `${pid} 1 ${pid} ${STARTED} ${BROWSER_ARGS[pid]}`),
        '--repo-- /slot',
        `--cdp-- ${cdpPort === '9542' ? pids.join(',') : ''}`,
        '',
      ].join('\n'),
    );
  }
  // A slot on a work branch: the idle reset reads it as not idle and resets.
  if (cmd.includes(IDLE_STATE_MARKER))
    return ok(`${IDLE_STATE_MARKER}\nlinked=0\nbranch=feat/work\nhead=a1\nbase=b2\ndirty=0\n`);
  if (cmd.startsWith(': farmslot-owned-process-reap')) {
    events.push('browser-session-reap');
    for (const [pid, survives] of browserSession) if (!survives) browserSession.delete(pid);
    return ok([...browserSession.keys()].map((pid) => `survivor ${pid}\n`).join(''));
  }
  if (cmd.includes('FARMSLOT_RUNNER_PATTERN=')) {
    if (claimDuringPaneProbe) {
      slotRow = {
        ...slotRow,
        current_run_id: 'incoming',
        lifecycle: 'busy',
        phase: 'working',
        slot_epoch: 2,
      };
    }
    return ok('456');
  }
  if (cmd.startsWith(`identityfile='${IDENTITY}'`)) {
    events.push('reap');
    if (claimAfterReap)
      slotRow = {
        ...slotRow,
        current_run_id: 'incoming',
        lifecycle: 'busy',
        phase: 'working',
        slot_epoch: 2,
      };
    return reapFails
      ? { stdout: '', stderr: 'preflight group 4242 survived SIGKILL\n', exitCode: 1 }
      : ok();
  }
  if (cmd.includes('has-session'))
    return { stdout: '', stderr: '', exitCode: claimDuringPaneProbe ? 0 : 1 };
  if (cmd.includes('list-panes'))
    return ok(cmd.includes('pane_pid') ? `%1${TMUX_FIELD_SEPARATOR}123\n` : '%1\n');
  if (cmd.includes('send-keys')) events.push('input-sent');
  if (cmd.startsWith('test -d') && hasMirrorArtifacts) return ok('yes');
  if (cmd.startsWith('rm -rf')) {
    events.push('task-clean');
    if (claimAfterTaskClean)
      slotRow = {
        ...slotRow,
        current_run_id: 'incoming',
        lifecycle: 'busy',
        phase: 'working',
        slot_epoch: 2,
      };
  }
  return ok();
};
const realState = await import('../../core/state.js');
mock.module('../../core/state.js', {
  namedExports: {
    ...realState,
    readSlotRow: async () => slotRow,
    updateSlotStatusIf: async (
      _id: string,
      predicate: (row: Readonly<Record<string, unknown>>) => boolean,
      fields: Record<string, unknown>,
    ) => applies(predicate, fields),
  },
});
const parking = await import('../../host-services/parked-work.js');
const fakePark: typeof parking.parkGitWork = async (_vars, options) => ({
  receipts: [],
  fingerprint: 'fixture',
  repoKey: 'fixture',
  namespace: `refs/farmslot/parked/${options.slotId}/`,
});
const fakeInventory: typeof parking.readParkedGitWork = async (_vars, slotId) => ({
  receipts: [],
  legacy: [],
  repoKey: 'fixture',
  namespace: `refs/farmslot/parked/${slotId}/`,
});
const fakeMutation: typeof parking.executeParkedGitMutation = async (
  vars,
  _options,
  _capture,
  command,
) => ({ ...(await execForTest(vars, command)), state: 'fixture' });
const fakeSavedMutation: typeof parking.executeSavedGitMutation = async (
  vars,
  _options,
  _capture,
  _expectedState,
  command,
) => ({ ...(await execForTest(vars, command)), state: 'fixture' });
mock.module('../../host-services/parked-work.js', {
  namedExports: {
    ...parking,
    parkGitWork: fakePark,
    readParkedGitWork: fakeInventory,
    executeParkedGitMutation: fakeMutation,
    executeSavedGitMutation: fakeSavedMutation,
    waitForSlotGitIndex: async () => {
      indexWaits += 1;
      if (indexUnreadable) throw new parking.ParkedWorkError('GIT_FAILED', 'not a repository');
      if (indexWaits >= indexLockedFrom)
        throw new parking.ParkedWorkError('GIT_BUSY', 'index.lock stayed');
    },
  },
});

const realExec = await import('../../core/exec.js');
mock.module('../../core/exec.js', { namedExports: { ...realExec, execOnSlot: execForTest } });

// Main added scaffolding collection after r6. Keep this runner-free release
// fixture at its existing mocked I/O boundary while retaining the claim callback.
const realScaffolding = await import('../../fleet/slot-scaffolding.js');
mock.module('../../fleet/slot-scaffolding.js', {
  namedExports: {
    ...realScaffolding,
    cleanupSlotOwnedPaths: (...args: Parameters<typeof realScaffolding.cleanupSlotOwnedPaths>) =>
      realScaffolding.cleanupSlotOwnedPaths(args[0], args[1], args[2], execForTest),
    excludeSlotScaffolding: async () => undefined,
    archiveSlotScaffolding: async (
      _vars: unknown,
      _project: unknown,
      options: { destination: string; beforeRemove?: () => Promise<void> },
    ) => {
      await options.beforeRemove?.();
      return { roots: 0, directory: options.destination };
    },
    retainTaskCheckouts: async () => {
      if (retainFailure)
        throw new Error('/slot-retained is not on the volume of checkouts/baseline');
      events.push('retain-checkouts');
    },
  },
});
const realNestedCheckouts = await import('../../fleet/nested-checkouts.js');
mock.module('../../fleet/nested-checkouts.js', {
  namedExports: { ...realNestedCheckouts, measureSlotRetention: async () => null },
});

const realCore = await import('../../core/index.js');
mock.module('../../core/index.js', {
  namedExports: {
    ...realCore,
    loadSlotVars: async () => ({
      slotId: SLOT_ID,
      remoteRepo: '/slot',
      host: 'macpro',
      machine: 'macpro',
      projectName: 'mm',
      platform: claimResult ? 'ios' : undefined,
      resourceVars: {
        ...(cdpPort ? { cdp_port: cdpPort } : {}),
        ...(claimResult ? { simulator: 'mm-1' } : {}),
      },
    }),
    loadProjectVars: async () => ({
      runtimeDir: '.agent',
      projectJson: {
        ...(recycleStartsRuntime ? { hooks: { recycle: '__proof_runtime__' } } : {}),
        ...(ownedSupport
          ? { fixtures: { owned_paths: [{ path: 'CLAUDE.local.md', state: 'retired' as const }] } }
          : {}),
      },
    }),
    readSlotField: async (_slotId: string, field: string) => slotRow[field] ?? null,
    readSlotRow: async () => slotRow,
    markSlotStatusIf: async (
      _slotId: string,
      predicate: (slot: Record<string, unknown>) => boolean,
      fields: Record<string, unknown>,
    ) => {
      if (claimBeforeMark) {
        slotRow = {
          ...slotRow,
          current_run_id: 'incoming',
          lifecycle: 'busy',
          phase: 'working',
          slot_epoch: 2,
        };
      }
      const applied = applies(predicate, fields);
      if (applied) markerWrites += 1;
      return { applied, epoch: Number(slotRow.slot_epoch) };
    },
    updateSlotStatusIf: async (
      _slotId: string,
      predicate: (slot: Record<string, unknown>) => boolean,
      fields: Record<string, unknown>,
    ) => applies(predicate, fields),
    resetSlotIf: async (_id: string, predicate: (row: Record<string, unknown>) => boolean) => {
      if (!predicate(slotRow)) return false;
      events.push('reset');
      slotRow = {
        ...slotRow,
        current_run_id: null,
        cleanup_run_id: null,
        lifecycle: 'ready',
        phase: null,
      };
      return true;
    },
    execOnSlot: execForTest,
  },
});
const realCopy = await import('../../core/slot-io.js');
mock.module('../../core/slot-io.js', {
  namedExports: {
    ...realCopy,
    slotCopyDir: async () => {
      events.push('artifact-copy');
    },
  },
});
const realStorage = await import('../../fleet/slot-storage-cleanup.js');
mock.module('../../fleet/slot-storage-cleanup.js', {
  namedExports: {
    ...realStorage,
    cleanupSlotStorage: async () => {
      events.push('storage-clean');
      return { deleted: [], skipped: [] };
    },
  },
});
const realResources = await import('../../fleet/resource-manager.js');
mock.module('../../fleet/resource-manager.js', {
  namedExports: {
    ...realResources,
    resolveSlotResources: async () =>
      Object.entries(resources).map(([id, definition]) => ({ id, definition, status: 'running' })),
    executeResourceControl: async (_slotId: string, id: string) => {
      assert.equal(slotRow.phase, 'releasing', 'a stop runs under the release fence');
      events.push(`stop:${id}`);
      return { ok: true };
    },
    executeResourceHealth: async (_slotId: string, id: string) => ({ ok: stillHealthy.has(id) }),
  },
});
const realTmux = await import('../../core/tmux.js');
mock.module('../../core/tmux.js', {
  namedExports: { ...realTmux, resolveTmuxSession: async () => 'mm-1' },
});
const realTracking = await import('./slot-tracking.js');
mock.module('./slot-tracking.js', {
  namedExports: { ...realTracking, assertSlotNotOperatorRoot: async () => undefined },
});
const realCapabilities = await import('../runtime-capabilities.js');
mock.module('../runtime-capabilities.js', {
  namedExports: {
    ...realCapabilities,
    releaseRuntimeCapabilitiesForSlot: async () => ({ ok: true, released: [], failures: [] }),
    getRuntimeCapabilityRegistry: () => ({
      settledStatus: async () => ({ catalog: [], leases: [] }),
      withSlotResourceShutdown: async (...args: unknown[]) => {
        const shutdown = args[4] as () => Promise<unknown>;
        if (args[3] && borrowedDevice) return { ok: false, reason: 'slot mm-2 uses this device' };
        return { ok: true, value: await shutdown() };
      },
    }),
  },
});
const realAttachments = await import('../terminal-attachment.js');
mock.module('../terminal-attachment.js', {
  namedExports: { ...realAttachments, terminalAttachmentCleanup: async () => ({ removed: [] }) },
});
const realNativeWorker = await import('../../runners/native/worker.js');
mock.module('../../runners/native/worker.js', {
  namedExports: { ...realNativeWorker, retireNativeWorkersForSlot: async () => undefined },
});

const realRuns = await import('../../runs/store.js');

const realOutput = await import('../../run-completion/output.js');
const codexDaemon = await import('../../runners/codex-daemon.js');
mock.module('../../runners/codex-daemon.js', {
  namedExports: {
    ...codexDaemon,
    cleanupCodexSlotRuntime: async (
      ...args: Parameters<typeof codexDaemon.cleanupCodexSlotRuntime>
    ) => runnerCleanupBlocker ?? codexDaemon.cleanupCodexSlotRuntime(...args),
  },
});
mock.module('../../run-completion/output.js', {
  namedExports: {
    ...realOutput,
    retainFinalRunArtifacts: async () => {
      events.push('retain-final-result');
      if (finalRetentionError) throw finalRetentionError;
      return 1;
    },
  },
});

const { slotRelease, slotReleasePreflight } = await import('./release.js');
const { connectSettlingNode } = await import('../../fleet/settling-node.test-support.js');
const { runArchive, runCleanup } = await import('../run/admin.js');
const { runDelete } = await import('../run/delete.js');
const { activePrepareAborts } = await import('./shared.js');
const { slotPrepare } = await import('./prepare.js');

const emit = (event: string, payload: unknown) =>
  emitted.push({ event, payload: payload as Record<string, unknown> });

// Queue an awaitable persist for every fixture id, even one deleted or archived by
// the test. The store ignores replaced records but still waits for earlier writes.
afterEach(async () => {
  await Promise.all(
    fixtureRuns.map((run) => realRuns.persistRunNow(run, 'release fixture teardown')),
  );
});

beforeEach(async () => {
  fixtureRuns = [];
  claimResult = undefined;
  resources = {};
  stillHealthy = new Set();
  borrowedDevice = false;
  healthyAfterRecycle = undefined;
  recycleStartsRuntime = false;
  ownedSupport = false;
  recycledRuntime = undefined;
  slotRow = { slot: SLOT_ID, lifecycle: 'ready', phase: null, slot_epoch: 1 };
  events = [];
  reapFails = false;
  runnerCleanupBlocker = null;
  finalRetentionError = null;
  emitted = [];
  claimBeforeMark = false;
  markerWrites = 0;
  claimDuringPaneProbe = false;
  claimAfterTaskClean = false;
  hasMirrorArtifacts = false;
  indexLockedFrom = Infinity;
  indexWaits = 0;
  indexUnreadable = false;
  retainFailure = false;
  claimAfterReap = false;
  cdpPort = undefined;
  browserSession = new Map();
  slotCommands = [];

  for (const [id, status] of [
    ['incoming', 'monitoring'],
    ['blocked', 'blocked'],
    ['finished', 'done'],
    ['cancelled', 'cancelled'],
  ] as const) {
    const run = realRuns.createRun(
      { flowType: 'dev', project: 'fixture', ticketOrPr: 'TEST-931-owner' },
      { deferBackgroundPersist: true },
    );
    run.id = id;
    run.status = status;
    fixtureRuns.push(run);
    writeFileSync(path.join(runRoot, id + '.json'), JSON.stringify(run));
  }
  await realRuns.loadAllRuns();
  activePrepareAborts.clear();
});

async function heldResultForDiscard() {
  const run = realRuns.getRun('blocked');
  assert.ok(run);
  run.status = 'needs-decision';
  run.slotId = SLOT_ID;
  run.output = {
    workerFinished: true,
    capturedAt: '2026-11-04T00:00:00Z',
    artifactManifest: [],
    manifestDigest: 'delivered',
    reportPath: 'artifacts/report.md',
  };
  const { buildResultDecision } = await import('../../run-completion/result-decision.js');
  run.decisions = [await buildResultDecision(run, 'complete')];
  slotRow.current_run_id = run.id;
  slotRow.task_file = '.task/dev/proof/TASK.md';
  return run;
}

test('a plain release leaves a slot whose owner is failing until the failure is written', async () => {
  const run = realRuns.getRun('incoming')!;
  run.slotId = SLOT_ID;
  slotRow.current_run_id = run.id;
  slotRow.lifecycle = 'busy';
  slotRow.phase = 'working';
  // The owner's failure is applied in memory while its one durable write stalls.
  let writing = () => {};
  const stalled = new Promise<void>((resolve) => (writing = resolve));
  let finish = () => {};
  const resume = new Promise<void>((resolve) => (finish = resolve));
  const realWriteFile = fsPromises.writeFile;
  fsPromises.writeFile = (async (...args: Parameters<typeof realWriteFile>) => {
    const [file, body] = args;
    if (
      typeof file === 'string' &&
      file.startsWith(path.join(runRoot, `${run.id}.json.tmp.`)) &&
      typeof body === 'string' &&
      (JSON.parse(body) as Run).status === 'failed'
    ) {
      writing();
      await resume;
    }
    return realWriteFile(...args);
  }) as typeof realWriteFile;
  syncBuiltinESMExports();
  try {
    const failure = realRuns.updateRunDurably(run.id, { status: 'failed' }, 'owner failed');
    await stalled;
    assert.equal(run.status, 'failed', 'memory already shows the failure');
    // Refused at once: a release let through would instead stop the worker.
    let bound: NodeJS.Timeout | undefined;
    await assert.rejects(
      Promise.race([
        slotRelease({ slotId: SLOT_ID }, emit),
        new Promise((_, reject) => {
          bound = setTimeout(() => reject(new Error('the release went ahead')), 2_000);
        }),
      ]).finally(() => clearTimeout(bound)),
      /non-terminal run/,
    );
    assert.deepEqual(events, [], 'its worker and checkout were left alone');
    finish();
    await failure;
  } finally {
    fsPromises.writeFile = realWriteFile;
    syncBuiltinESMExports();
  }
  assert.equal((await slotRelease({ slotId: SLOT_ID }, emit)).released, true, 'then it may go');
});

for (const outcome of ['free', 'held'] as const)
  test(`release frees the slot simulator before its task goes; a ${outcome} claim keeps no slot`, async () => {
    claimResult = { outcome, stopped: [], detail: 'fixture' };
    slotRow.task_file = '.task/dev/proof/TASK.md';
    assert.equal((await slotRelease({ slotId: SLOT_ID }, emit)).released, true);
    assert.equal(events.filter((event) => event === 'device-claims').length, 1);
    assert(events.indexOf('device-claims') < events.indexOf('task-clean'));
    assert.equal(slotRow.lifecycle, 'ready');
  });

const resource = (id: string, type: ResourceDefinition['type']): ResourceDefinition => ({
  type,
  label: id,
  streamable: false,
  controllable: true,
  hooks: { shutdown: `__stop_${id}__`, health: `__health_${id}__` },
});

test('a full reset stops the device claim and every resource under its own fence before the task goes', async () => {
  resources = {
    'dev-server': resource('dev-server', 'dev-server'),
    'ios-sim': resource('ios-sim', 'device'),
    // Connected for good: a no-op shutdown on a device leaves nothing to stop.
    phone: {
      ...resource('phone', 'device'),
      hooks: { shutdown: 'true', health: '__health_phone__' },
    },
    external: { ...resource('external', 'dev-server'), controllable: false },
  };
  stillHealthy = new Set(['phone', 'dev-server', 'ios-sim']);
  claimResult = { outcome: 'free', stopped: ['4242'] };
  slotRow.task_file = '.task/dev/proof/TASK.md';
  const params = { slotId: SLOT_ID, forceReset: true };

  // An ordinary release frees the claim and keeps the resources warm.
  assert.equal((await slotRelease(params, emit)).released, true);
  assert.deepEqual(
    events.filter((event) => event.startsWith('stop:')),
    [],
  );

  events = [];
  stillHealthy = new Set(['phone']);
  slotRow.task_file = '.task/dev/proof/TASK.md';
  const options = { stopResources: true, expectedSlotEpoch: 1 };
  assert.equal((await slotRelease(params, emit, options)).released, true);
  const stops = events.filter((event) => /^(?:stop:|device-claims|task-clean)/u.test(event));
  assert.deepEqual(stops.slice(0, 3), ['device-claims', 'stop:ios-sim', 'stop:dev-server']);
  assert(stops.indexOf('task-clean') > 2);
  assert.equal(slotRow.lifecycle, 'ready');
});

for (const [name, survivor, arrange] of [
  [
    'the agent-device daemon',
    /agent-device: daemon 4242 also holds another device/u,
    () =>
      (claimResult = {
        outcome: 'held',
        stopped: [],
        detail: 'daemon 4242 also holds another device',
      }),
  ],
  [
    'a dev server',
    /dev-server: post-verify still running/u,
    () => (stillHealthy = new Set(['dev-server'])),
  ],
  [
    'a simulator another slot borrows',
    /ios-sim: slot mm-2 uses this device/u,
    () => (borrowedDevice = true),
  ],
] as const)
  test(`a full reset keeps the slot held and its files when ${name} stays`, async () => {
    resources = {
      'dev-server': resource('dev-server', 'dev-server'),
      'ios-sim': resource('ios-sim', 'device'),
    };
    arrange();
    slotRow.task_file = '.task/dev/proof/TASK.md';
    await assert.rejects(
      slotRelease({ slotId: SLOT_ID, forceReset: true }, emit, { stopResources: true }),
      survivor,
    );
    assert.equal(slotRow.lifecycle, 'held');
    assert.match(String(slotRow.held_reason), survivor);
    assert.equal(events.includes('stop:ios-sim'), !borrowedDevice);
    for (const event of ['task-clean', 'storage-clean', 'reset'])
      assert.equal(events.includes(event), false, event);
  });

for (const [name, bound, refusal] of [
  ['was claimed again', { expectedSlotEpoch: 0 }, /moved past epoch 0/u],
  [
    'was parked and released, with no new claim',
    { expectedSlotEpoch: 1, expectedManualSession: 'a' },
    /no longer reserved by session a/u,
  ],
] as const)
  test(`a full reset touches nothing once its slot ${name}`, async () => {
    resources = { 'ios-sim': resource('ios-sim', 'device') };
    const options = { stopResources: true, ...bound };
    const result = await slotRelease({ slotId: SLOT_ID, forceReset: true }, emit, options);
    assert.equal(result.released, false);
    assert.match(result.reason ?? '', refusal);
    assert.deepEqual(events, []);
    assert.equal(slotRow.lifecycle, 'ready');
  });

test('a full reset stops what the recycle hook started, or holds the slot', async (t) => {
  t.after(() => recycledRuntime?.kill('SIGTERM'));
  recycleStartsRuntime = true;
  resources = { 'dev-server': resource('dev-server', 'dev-server') };
  const release = () =>
    slotRelease({ slotId: SLOT_ID, forceReset: true }, emit, { stopResources: true });
  assert.equal((await release()).released, true);
  assert.ok(recycledRuntime, 'the recycle hook ran');
  assert.deepEqual(
    events.filter((event) => /^(?:stop:|reset)/u.test(event)),
    ['stop:dev-server', 'stop:dev-server', 'reset'],
  );
  recycledRuntime.kill('SIGTERM');
  healthyAfterRecycle = 'dev-server';
  events = [];
  await assert.rejects(release(), /dev-server: post-verify still running/u);
  assert.equal(slotRow.lifecycle, 'held');
  assert.equal(events.includes('reset'), false);
});

test('named discard retains a held result before removing its task and performs Close', async () => {
  const run = await heldResultForDiscard();
  const result = await slotRelease(
    { slotId: SLOT_ID, forceReset: true, expectedRunId: run.id },
    emit,
  );
  assert.equal(result.released, true);
  assert(events.indexOf('retain-final-result') >= 0);
  assert(events.indexOf('retain-final-result') < events.indexOf('task-clean'));
  assert.equal(run.resultDecisionReceipt?.action, 'close-result');
});

for (const cleanupOnly of [false, true])
  test(`named discard waits while the engine still sends ${cleanupOnly ? 'a cleanup-only' : 'the'} held result back`, async () => {
    const run = await heldResultForDiscard();
    // A failed release whose stop was unconfirmed leaves the run only as the slot's cleanup owner.
    if (cleanupOnly) {
      slotRow.current_run_id = null;
      slotRow.cleanup_run_id = run.id;
    }
    run.steps = [
      {
        name: 'complete',
        status: 'failed',
        outputs: {
          gatePrerequisiteRefusal: {
            reasons: [
              {
                code: 'deterministic-stale',
                prerequisite: 'deterministic',
                message: 'Step 4 is stale.',
                actionId: 'hold',
              },
            ],
          },
        },
      },
    ];
    run.engineState = { ...run.engineState, staleReceiptHold: {} };
    await assert.rejects(
      slotRelease({ slotId: SLOT_ID, forceReset: true, expectedRunId: run.id }, emit),
      /still sending back to its worker/,
    );
    assert.deepEqual(events, [], 'nothing on the slot was stopped, retained or removed');
    assert.equal(slotRow.current_run_id ?? slotRow.cleanup_run_id, run.id);
    assert.equal(run.status, 'needs-decision');
    assert.equal(realRuns.getRun(run.id)?.resultDecisionReceipt, undefined, 'not closed');

    // Handed to a person, the same discard performs Close.
    run.engineState = { ...run.engineState, staleReceiptHold: undefined };
    const result = await slotRelease(
      { slotId: SLOT_ID, forceReset: true, expectedRunId: run.id },
      emit,
    );
    assert.equal(result.released, true);
    assert.equal(run.resultDecisionReceipt?.action, 'close-result');
  });

test('named discard retains a cleanup-only held owner before task deletion', async () => {
  const run = await heldResultForDiscard();
  slotRow.current_run_id = null;
  slotRow.cleanup_run_id = run.id;
  const result = await slotRelease(
    { slotId: SLOT_ID, forceReset: true, expectedRunId: run.id },
    emit,
  );
  assert.equal(result.released, true);
  assert(events.indexOf('retain-final-result') >= 0);
  assert(events.indexOf('retain-final-result') < events.indexOf('task-clean'));
  assert.equal(run.resultDecisionReceipt?.action, 'close-result');
});

test('failed named-discard retention holds the source instead of deleting learning data', async () => {
  const run = await heldResultForDiscard();
  finalRetentionError = new Error('Final artifacts unavailable');
  await assert.rejects(
    slotRelease({ slotId: SLOT_ID, forceReset: true, expectedRunId: run.id }, emit),
    /Final result retention failed/,
  );
  assert.equal(run.status, 'needs-decision');
  assert.equal(slotRow.lifecycle, 'held');
  assert.equal(events.includes('task-clean'), false);
});

test('a warm release frees the simulator again after its own preflight', async () => {
  claimResult = { outcome: 'free', stopped: [] };
  const result = await slotRelease({ slotId: SLOT_ID, forceReset: true, keepWarm: true }, emit);
  assert.equal(result.released, true);
  const claims = events.filter((event) => event === 'device-claims' || event === 'reset');
  assert.deepEqual(claims, ['device-claims', 'device-claims', 'reset']);
});

for (const kind of ['cold', 'keep-work', 'keep-warm'] as const)
  test(`a ${kind} release whose Git index never settles holds the slot instead of reporting it ready`, async () => {
    const params = {
      slotId: SLOT_ID,
      forceReset: true,
      keepWork: kind === 'keep-work',
      keepWarm: kind === 'keep-warm',
    };
    // A warm release checks once more after its re-prepare, which runs Git work of its own.
    indexLockedFrom = kind === 'keep-warm' ? 2 : 1;
    await assert.rejects(slotRelease(params, emit), /Git did not settle: index\.lock stayed/);
    assert.equal(slotRow.lifecycle, 'held');
  });

test('a warm release that ended its finished owner still names the busy Git index', async () => {
  slotRow.current_run_id = 'finished';
  indexLockedFrom = 2;
  await assert.rejects(
    slotRelease({ slotId: SLOT_ID, keepWarm: true, expectedRunId: 'finished' }, emit),
    /Git did not settle: index\.lock stayed/,
  );
  assert.equal(slotRow.lifecycle, 'held');
  assert.match(String(slotRow.held_reason), /Git did not settle/);
});

test('a checkout whose index cannot be read is left to the next prepare to refuse', async () => {
  indexUnreadable = true;
  const result = await slotRelease({ slotId: SLOT_ID, forceReset: true }, emit);
  assert.equal(result.released, true);
  assert.ok(
    emitted.some(({ payload }) => JSON.stringify(payload).includes('Git index not checked')),
  );
});

test('ordinary and unnamed force release refuse a non-terminal owner before teardown', async () => {
  slotRow.current_run_id = 'incoming';

  for (const forceReset of [false, true])
    await assert.rejects(
      slotRelease({ slotId: SLOT_ID, keepWork: true, forceReset }, emit),
      /non-terminal run incoming/,
    );
  assert.equal(markerWrites, 0);
  assert.equal(
    emitted.filter((e) => e.event === 'slot.release.step' && e.payload.name === 'agent').length,
    0,
  );
});

test('release CAS refuses a run claimed after preflight', async () => {
  claimBeforeMark = true;
  await assert.rejects(
    slotRelease({ slotId: SLOT_ID, keepWork: true }, emit),
    /non-terminal run incoming/,
  );
  assert.equal(markerWrites, 0);
  assert.equal(slotRow.current_run_id, 'incoming');
  assert.equal(slotRow.phase, 'working');
});

test('a late claim aborts teardown before agent exit and leaves its fields intact', async () => {
  const lateClaim = (event: string, payload: unknown) => {
    emit(event, payload);
    if (event === 'slot.release.step' && (payload as { name: string }).name === 'capabilities') {
      slotRow = {
        ...slotRow,
        current_run_id: 'incoming',
        lifecycle: 'busy',
        phase: 'working',
        slot_epoch: 2,
      };
    }
  };
  await assert.rejects(
    slotRelease({ slotId: SLOT_ID, keepWork: true }, lateClaim),
    /non-terminal run incoming/,
  );
  assert.equal(slotRow.current_run_id, 'incoming');
  assert.equal(slotRow.phase, 'working');
  assert.equal(slotRow.slot_epoch, 2);
  assert.equal(
    emitted.filter((e) => e.event === 'slot.release.step' && e.payload.name === 'agent').length,
    0,
  );
});

test('internal blocked-run restart retains its explicitly bound release authority', async () => {
  slotRow.current_run_id = 'blocked';

  const result = await slotRelease(
    { slotId: SLOT_ID, keepWork: true, expectedRunId: 'blocked' },
    emit,
    { restartRunId: 'blocked' },
  );
  assert.equal(result.released, true);
});

test('a claim during pane scanning refuses the graceful exit before typing', async () => {
  claimDuringPaneProbe = true;
  await assert.rejects(
    slotRelease({ slotId: SLOT_ID, keepWork: true }, emit),
    /non-terminal run incoming/,
  );
  assert.ok(!events.includes('input-sent'));
  assert.equal(slotRow.current_run_id, 'incoming');
  assert.equal(slotRow.slot_epoch, 2);
});

test('named force release can explicitly discard the named active workspace', async () => {
  slotRow.current_run_id = 'incoming';

  const result = await slotRelease(
    { slotId: SLOT_ID, keepWork: true, forceReset: true, expectedRunId: 'incoming' },
    emit,
  );
  assert.equal(result.released, true);
});

test('a release stops and joins an in-flight prepare before reaping its scope', async () => {
  // Dependency install is still running: no identity exists yet, so a reap
  // alone finds nothing and the prepare would launch its holder afterwards.
  activePrepareAborts.set(SLOT_ID, {
    abort: () => events.push('prepare-aborted'),
    settled: new Promise<void>((resolve) =>
      setTimeout(() => {
        events.push('prepare-settled');
        resolve();
      }, 20),
    ),
  });

  const result = await slotRelease({ slotId: SLOT_ID, keepWork: true }, emit);

  assert.deepEqual(result, { released: true });
  assert.deepEqual(events.slice(0, 3), ['prepare-aborted', 'prepare-settled', 'reap']);
});

test('a preflight group that survives the reap keeps the slot held and fails the release', async () => {
  reapFails = true;

  await assert.rejects(
    slotRelease({ slotId: SLOT_ID, keepWork: true }, emit),
    /Slot macpro-mm-1 stays held: Prepare scope cleanup failed: preflight group 4242 survived/,
  );

  assert.equal(slotRow.lifecycle, 'held');
  assert.equal(slotRow.phase, 'occupied');
  assert.match(String(slotRow.held_reason), /Prepare scope cleanup failed/);
  assert.equal(slotRow.releasing_since, null);
  assert.ok(!events.includes('reset'), 'readiness is never published');
  const completed = emitted.find((entry) => entry.event === 'script.complete');
  assert.equal(completed?.payload.exitCode, 1);
});

// macpro-mmt-1: release refused on a surviving preflight group, and the run's detached
// recipe browser and harness kept running for days because the browser reap was skipped.
test('a surviving preflight group still lets the release stop the detached browser session', async () => {
  reapFails = true;
  cdpPort = '9542';
  browserSession = new Map([
    [11425, false],
    [20419, false],
  ]);

  await assert.rejects(
    slotRelease({ slotId: SLOT_ID, keepWork: true }, emit),
    /stays held: Prepare scope cleanup failed: preflight group 4242 survived/,
  );

  assert.equal(browserSession.size, 0, 'the detached browser session outlived the release');
  assert.ok(events.includes('browser-session-reap'));
  assert.equal(slotRow.lifecycle, 'held');
  assert.ok(!events.includes('reset'), 'readiness is never published');
});

test('every release reap still runs and the held reason names each failure', async () => {
  reapFails = true;
  runnerCleanupBlocker = 'Runner runtime 777 survived cleanup';
  cdpPort = '9542';
  browserSession = new Map([
    [11425, false],
    [20419, true],
  ]);

  await assert.rejects(slotRelease({ slotId: SLOT_ID, keepWork: true }, emit), /stays held/);

  assert.ok(events.includes('browser-session-reap'));
  assert.deepEqual([...browserSession.keys()], [20419]);
  const reason = String(slotRow.held_reason);
  assert.match(reason, /preflight group 4242 survived/);
  assert.match(reason, /Runner runtime 777 survived cleanup/);
  assert.match(reason, /20419/);
});

test('a prepare that never stops keeps the slot held and fails the release', async () => {
  // A git command stalled on a dropped network never observes the abort.
  activePrepareAborts.set(SLOT_ID, {
    abort: () => events.push('prepare-aborted'),
    settled: new Promise<void>(() => {}),
  });

  await assert.rejects(
    slotRelease({ slotId: SLOT_ID, keepWork: true }, emit, {
      prepareStopTimeoutMs: 60,
      prepareStopHeartbeatMs: 10,
    }),
    /Slot macpro-mm-1 stays held: In-flight prepare did not stop within/,
  );
  assert.ok(
    emitted.some(
      (entry) =>
        entry.event === 'slot.release.step' &&
        String(entry.payload.detail).startsWith('Waiting for in-flight prepare to stop'),
    ),
    'the wait reports progress so a CLI idle timeout does not end it first',
  );

  assert.equal(slotRow.lifecycle, 'held');
  assert.equal(slotRow.phase, 'occupied');
  assert.match(String(slotRow.held_reason), /In-flight prepare did not stop within/);
  assert.equal(slotRow.releasing_since, null);
  assert.ok(!events.includes('reap'), 'the unfinished prepare is not reaped underneath');
  assert.ok(!events.includes('reset'), 'readiness is never published');
  const completed = emitted.find((entry) => entry.event === 'script.complete');
  assert.equal(completed?.payload.exitCode, 1);
});

test('a prepare started while the slot is releasing is refused', async () => {
  // The release reads the in-flight registry once, so a later prepare must not start.
  slotRow = { ...slotRow, lifecycle: 'busy', phase: 'releasing' };

  await assert.rejects(slotPrepare({ slotId: SLOT_ID }, emit), /is being released/);

  assert.equal(activePrepareAborts.has(SLOT_ID), false, 'the refused prepare deregisters');
});

test('a bound release that loses its preflight owner returns not released', async () => {
  slotRow.current_run_id = 'finished';

  claimBeforeMark = true;
  assert.deepEqual(
    await slotRelease({ slotId: SLOT_ID, keepWork: true, expectedRunId: 'finished' }, emit),
    { released: false, reason: `Slot ${SLOT_ID} is held by run incoming, not run finished` },
  );
  assert.equal(slotRow.current_run_id, 'incoming');
  assert.equal(markerWrites, 0);
});

test('missing owner records refuse release with explicit named RPC guidance', async () => {
  slotRow.current_run_id = 'missing';
  await assert.rejects(
    slotRelease({ slotId: SLOT_ID, keepWork: true }, emit),
    /held by missing run missing.*slot.release RPC/,
  );
  assert.equal(markerWrites, 0);
});

test('a claim during scaffolding collection refuses task deletion and storage cleanup', async () => {
  slotRow.task_file = '.task/dev/proof/TASK.md';
  const lateClaim = (event: string, payload: unknown) => {
    emit(event, payload);
    if (event === 'slot.release.step' && (payload as { name: string }).name === 'scaffolding') {
      slotRow = {
        ...slotRow,
        current_run_id: 'incoming',
        lifecycle: 'busy',
        phase: 'working',
        slot_epoch: 2,
      };
    }
  };
  await assert.rejects(slotRelease({ slotId: SLOT_ID }, lateClaim), /non-terminal run incoming/);
  assert.ok(!events.includes('task-clean'));
  assert.ok(!events.includes('storage-clean'));
  assert.equal(slotRow.current_run_id, 'incoming');
  assert.equal(slotRow.slot_epoch, 2);
});

// F313: releases copied artifacts the completion mirror already held (882 MB on audiolab-6, F298)
// or never indexed (851 MB of APKs on audiolab-4), all inside the 300 s teardown budget.
test('a release copies no artifacts back, however many the task holds', async () => {
  slotRow.task_file = '.task/dev/proof/TASK.md';
  hasMirrorArtifacts = true;
  await slotRelease({ slotId: SLOT_ID }, emit);
  assert.ok(!events.includes('artifact-copy'));
  assert.ok(!slotCommands.some((command) => command.includes('/artifacts')));
  assert.ok(events.includes('task-clean'));
});

// F313: 8385c3c3's archive released macpro-audiolab-6 with no caller reading the step stream,
// and timed out at 360 s with nothing in the gateway log to say which step hung.
test('every release step reaches the gateway log with its slot and elapsed time', async (t) => {
  slotRow.task_file = '.task/dev/proof/TASK.md';
  const log = t.mock.method(console, 'log', () => undefined);
  await slotRelease({ slotId: SLOT_ID }, emit);
  const steps = log.mock.calls
    .map((call) => String(call.arguments[0]))
    .filter((line) => line.startsWith(`[slot.release] ${SLOT_ID} `));
  const streamed = emitted.filter((entry) => entry.event === 'slot.release.step');
  assert.ok(streamed.length > 0);
  assert.equal(steps.length, streamed.length, 'one log line per streamed step');
  for (const line of steps) assert.match(line, /^\[slot\.release\] \S+ \S+ \+\d+ms: /);
  assert.ok(steps.some((line) => / scaffolding \+\d+ms: /.test(line)));
});

// F310: a release that keeps the agents collects no scaffolding but still deletes the task, so
// its nested checkouts are moved aside first.
test('a release keeping the agents moves nested checkouts aside before deleting the task', async () => {
  slotRow.task_file = '.task/dev/proof/TASK.md';
  await slotRelease({ slotId: SLOT_ID, preserveAgents: true }, emit);
  const moved = events.indexOf('retain-checkouts');
  assert.ok(moved >= 0, 'checkouts moved aside');
  assert.ok(moved < events.indexOf('task-clean'), 'before the task directory is deleted');
});

test('a release keeping the agents that cannot keep its checkouts holds the slot, and a retry completes', async () => {
  slotRow.task_file = '.task/dev/proof/TASK.md';
  retainFailure = true;
  await assert.rejects(
    slotRelease({ slotId: SLOT_ID, preserveAgents: true }, emit),
    /Nested checkouts could not be kept; cleanup stopped: .*not on the volume/,
  );
  assert.equal(slotRow.lifecycle, 'held');
  assert.match(String(slotRow.held_reason), /Nested checkouts could not be kept/);
  assert.ok(!events.includes('task-clean'), 'the task directory stays');
  retainFailure = false;
  await slotRelease({ slotId: SLOT_ID, preserveAgents: true }, emit);
  assert.ok(events.includes('retain-checkouts'));
  assert.ok(events.includes('task-clean'));
});

test('a claim during task deletion refuses the following storage cleanup', async () => {
  slotRow.task_file = '.task/dev/proof/TASK.md';
  claimAfterTaskClean = true;
  await assert.rejects(slotRelease({ slotId: SLOT_ID }, emit), /non-terminal run incoming/);
  assert.ok(events.includes('task-clean'));
  assert.ok(!events.includes('storage-clean'));
  assert.equal(slotRow.current_run_id, 'incoming');
});

test('a bound owner change during teardown returns not released and preserves the new claim', async () => {
  slotRow.current_run_id = 'finished';
  const lateClaim = (event: string, payload: unknown) => {
    emit(event, payload);
    if (event === 'slot.release.step' && (payload as { name: string }).name === 'capabilities')
      slotRow = {
        ...slotRow,
        current_run_id: 'incoming',
        lifecycle: 'busy',
        phase: 'working',
        slot_epoch: 2,
      };
  };
  assert.deepEqual(
    await slotRelease({ slotId: SLOT_ID, keepWork: true, expectedRunId: 'finished' }, lateClaim),
    { released: false, reason: `Slot ${SLOT_ID} moved to another owner` },
  );
  assert.equal(slotRow.current_run_id, 'incoming');
  assert.equal(slotRow.phase, 'working');
  assert.equal(slotRow.slot_epoch, 2);
});

test('an older replay cannot release a newer claim by the same run', async () => {
  slotRow.current_run_id = 'incoming';
  slotRow.slot_epoch = 2;
  assert.deepEqual(
    await slotRelease({ slotId: SLOT_ID, keepWork: true, expectedRunId: 'incoming' }, emit, {
      restartRunId: 'incoming',
      expectedSlotEpoch: 1,
    }),
    { released: false, reason: `Slot ${SLOT_ID} moved past epoch 1` },
  );
  assert.equal(markerWrites, 0);
  assert.equal(slotRow.slot_epoch, 2);
});

test('a claim after agent teardown stops release before aborting the new prepare', async () => {
  activePrepareAborts.set(SLOT_ID, {
    abort: () => events.push('new-prepare-aborted'),
    settled: Promise.resolve(),
  });
  const lateClaim = (event: string, payload: unknown) => {
    emit(event, payload);
    if (event === 'slot.release.step' && (payload as { detail: string }).detail === 'Agent killed')
      slotRow = {
        ...slotRow,
        current_run_id: 'incoming',
        lifecycle: 'busy',
        phase: 'preparing',
        slot_epoch: 2,
      };
  };
  await assert.rejects(
    slotRelease({ slotId: SLOT_ID, keepWork: true }, lateClaim),
    /non-terminal run incoming/,
  );
  assert.ok(!events.includes('new-prepare-aborted'));
  assert.equal(slotRow.current_run_id, 'incoming');
});

test('a claim during prepare reaping stops attachment cleanup and session archival', async () => {
  claimAfterReap = true;
  await assert.rejects(
    slotRelease({ slotId: SLOT_ID, keepWork: true }, emit),
    /non-terminal run incoming/,
  );
  assert.ok(events.includes('reap'));
  assert.equal(
    emitted.filter(
      (entry) =>
        entry.event === 'slot.release.step' &&
        ['attachments', 'session-archive'].includes(String(entry.payload.name)),
    ).length,
    0,
  );
  assert.equal(slotRow.current_run_id, 'incoming');
});

test('keep-work release removes declared support after ending workers', async () => {
  ownedSupport = true;
  assert.deepEqual(await slotRelease({ slotId: SLOT_ID, keepWork: true }, emit), {
    released: true,
  });
  assert.equal(events.filter((event) => event === 'owned-support').length, 1);
  assert.ok(events.indexOf('owned-support') < events.indexOf('reset'));
});

test('release preserving workers keeps their declared support files', async () => {
  ownedSupport = true;
  assert.deepEqual(
    await slotRelease({ slotId: SLOT_ID, keepWork: true, preserveAgents: true }, emit),
    { released: true },
  );
  assert.ok(!events.includes('owned-support'));
});

test("a release stops the browser session a run left on the slot's CDP port", async () => {
  cdpPort = '9542';
  browserSession = new Map([
    [11425, false],
    [20419, false],
  ]);

  assert.deepEqual(await slotRelease({ slotId: SLOT_ID, keepWork: true }, emit), {
    released: true,
  });

  assert.equal(browserSession.size, 0);
  assert.ok(events.indexOf('browser-session-reap') < events.indexOf('reset'));
});

test('explicit release stops a checkout-profile browser outside the managed CDP port', async () => {
  cdpPort = '9543';
  browserSession = new Map([[20419, false]]);

  assert.deepEqual(await slotRelease({ slotId: SLOT_ID, keepWork: true }, emit), {
    released: true,
  });

  assert.equal(browserSession.size, 0);
  assert.ok(events.indexOf('browser-session-reap') < events.indexOf('reset'));
});

test('a browser session process that survives keeps the slot held and names it', async () => {
  cdpPort = '9542';
  browserSession = new Map([
    [11425, false],
    [20419, true],
  ]);

  await assert.rejects(
    slotRelease({ slotId: SLOT_ID, keepWork: true }, emit),
    /Slot macpro-mm-1 stays held: Browser session process 20419 \(Google Chrome for Testing .*\) on CDP port 9542 did not stop/,
  );
  assert.equal(slotRow.lifecycle, 'held');
  assert.match(String(slotRow.held_reason), /Browser session process 20419/);
  assert.ok(!events.includes('reset'), 'readiness is never published');
});

// Delete and archive end a cancelled run, and the run view's Release frees its slot:
// delete and explicit Release park before reset; archive preserves the checkout.
async function releaseFromRunView(): Promise<void> {
  const hold = cancelledRunSlotHold({
    slot: SLOT_ID,
    lifecycle: 'held',
    phase: 'occupied',
    currentRunId: 'cancelled',
    heldReason: cancelledRunHoldReason('cancelled'),
  });
  if (!hold) return assert.fail('the kept slot has no hold');
  assert.equal(
    await releaseCancelledRunSlot((_method, params) => slotRelease(params, emit), hold),
    null,
  );
}

const CANCELLED_SLOT_RELEASES: Array<[string, () => Promise<unknown>, boolean]> = [
  ['delete', () => runDelete({ runId: 'cancelled' }, emit), true],
  ['archive', () => runArchive({ runId: 'cancelled' }, emit), true],
  ['the run view Release', releaseFromRunView, false],
];

for (const [action, release, endsRun] of CANCELLED_SLOT_RELEASES) {
  test(`${action} of a cancelled run releases ownership under its checkout policy`, async (t) => {
    realRuns.updateRun('cancelled', { slotId: SLOT_ID });
    slotRow = {
      ...slotRow,
      current_run_id: 'cancelled',
      lifecycle: 'held',
      phase: 'occupied',
      held_reason: cancelledRunHoldReason('cancelled'),
    };
    const log = t.mock.method(console, 'log', () => {});

    await release();

    assert.ok(events.includes('reset'), 'the slot was released');
    assert.equal(realRuns.getRun('cancelled') === undefined, endsRun);
    assert.equal(
      log.mock.calls.filter((call) =>
        /reset discards HEAD 5d0c1a7e and 2 dirty file\(s\) of run cancelled/.test(
          String(call.arguments[0]),
        ),
      ).length,
      0,
      'release preserves local work rather than discarding it',
    );
    assert.ok(
      !slotCommands.some((cmd) => cmd.startsWith('lsof -a -d cwd')),
      'no process using the checkout is consulted',
    );
  });
}

test('cleanup archives a week-old cancelled run only after releasing its kept slot', async (t) => {
  // Cleanup archives failed and cancelled runs untouched for 7 days.
  const cancelled = { ...realRuns.getRun('cancelled'), slotId: SLOT_ID };
  cancelled.updatedAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
  writeFileSync(path.join(runRoot, 'cancelled.json'), JSON.stringify(cancelled));
  await realRuns.loadAllRuns();
  slotRow = {
    ...slotRow,
    current_run_id: 'cancelled',
    lifecycle: 'held',
    phase: 'occupied',
    held_reason: cancelledRunHoldReason('cancelled'),
  };
  t.mock.method(console, 'log', () => {});
  let presentAtRelease: boolean | undefined;
  const slot = {
    returnToIdle: async (): Promise<
      import('../../run-lifecycle/safe-idle-slot.js').SafeIdleSlotResult
    > => ({ kind: 'ready' }),
    preflight: slotReleasePreflight,
    release: (
      params: Parameters<typeof slotRelease>[0],
      releaseEmit: Parameters<typeof slotRelease>[1],
    ) => {
      presentAtRelease = realRuns.getRun('cancelled') !== undefined;
      return slotRelease(params, releaseEmit);
    },
  };

  const result = await runCleanup({ dryRun: false }, slot);

  assert.equal(presentAtRelease, true, 'the slot is released before the run leaves the store');

  assert.ok(result.runsArchived.includes('cancelled'));
  assert.ok(events.includes('reset'), 'the kept ownership was released, not orphaned');
  assert.equal(slotRow.current_run_id ?? null, null);
  assert.equal(realRuns.getRun('cancelled'), undefined, 'the run was archived after');
});

test('deleting a cancelled run leaves a slot another active run owns', async () => {
  realRuns.updateRun('cancelled', { slotId: SLOT_ID });
  slotRow = { ...slotRow, current_run_id: 'incoming', lifecycle: 'busy', phase: 'working' };

  assert.deepEqual(await runDelete({ runId: 'cancelled' }, emit), { ok: true });

  assert.equal(slotRow.current_run_id, 'incoming');
  assert.ok(!events.includes('reset'));
  assert.equal(realRuns.getRun('cancelled'), undefined);
});

for (const mode of ['automatic', 'manual', 'ordinary'])
  test(`${mode} recovery preserves its recycle policy`, async (t) => {
    const recovery = mode !== 'ordinary';
    recycleStartsRuntime = true;
    slotRow.current_run_id = 'finished';
    if (recovery) {
      slotRow.workspace_recovery = { id: 'cold-recovery' };
      slotRow.phase = 'releasing';
    }
    t.after(async () => {
      if (
        recycledRuntime &&
        recycledRuntime.exitCode === null &&
        recycledRuntime.signalCode === null
      ) {
        const exited = once(recycledRuntime, 'exit');
        recycledRuntime.kill('SIGTERM');
        await exited;
      }
    });
    const result = await slotRelease(
      { slotId: SLOT_ID, forceReset: !recovery },
      emit,
      recovery
        ? {
            workspaceRecovery: {
              id: 'cold-recovery',
              epoch: 1,
              verifyWork: async () => {},
              discardLocalWork: false,
              skipRecycle: mode === 'automatic',
            },
          }
        : undefined,
    );
    assert.equal(result.released, true);
    assert.equal(
      Boolean(recycledRuntime),
      mode !== 'automatic',
      'manual recovery and ordinary release retain recycle; automatic recovery stays cold',
    );
  });

test('release retains a failed unpublished task before deleting its artifacts', async () => {
  const run = realRuns.getRun('blocked')!;
  run.status = 'failed';
  run.taskFile = '/gateway/tasks/dev/proof/TASK.md';
  run.engineState = { taskInit: { taskFile: run.taskFile, status: 'initialized' } };
  run.slotId = SLOT_ID;
  slotRow.current_run_id = run.id;
  slotRow.task_file = '.task/dev/proof/TASK.md';
  const result = await slotRelease(
    { slotId: SLOT_ID, forceReset: true, expectedRunId: run.id },
    emit,
  );
  assert.equal(result.released, true);
  assert(events.indexOf('retain-final-result') >= 0);
  assert(events.indexOf('retain-final-result') < events.indexOf('task-clean'));
});

test('failed unpublished task retention failure keeps the task and holds its slot', async () => {
  const run = realRuns.getRun('blocked')!;
  run.status = 'failed';
  run.taskFile = '/gateway/tasks/dev/proof/TASK.md';
  run.engineState = { taskInit: { taskFile: run.taskFile, status: 'initialized' } };
  run.slotId = SLOT_ID;
  slotRow.current_run_id = run.id;
  slotRow.task_file = '.task/dev/proof/TASK.md';
  finalRetentionError = new Error('Original task evidence unavailable');
  await assert.rejects(
    slotRelease({ slotId: SLOT_ID, forceReset: true, expectedRunId: run.id }, emit),
    /Final result retention failed/,
  );
  assert.equal(events.includes('task-clean'), false);
  assert.equal(slotRow.lifecycle, 'held');
});

test('a task that failed before initialization has no artifact retention prerequisite', async () => {
  const run = realRuns.getRun('blocked')!;
  run.status = 'failed';
  run.taskFile = '/gateway/tasks/dev/proof/TASK.md';
  run.slotId = SLOT_ID;
  run.engineState = { taskInit: { taskFile: run.taskFile, status: 'pending' } };
  slotRow.current_run_id = run.id;
  slotRow.task_file = '.task/dev/proof/TASK.md';
  finalRetentionError = new Error('artifact mirror refresh has no source artifacts');
  const result = await slotRelease(
    { slotId: SLOT_ID, forceReset: true, expectedRunId: run.id },
    emit,
  );
  assert.equal(result.released, true);
  assert.equal(events.includes('retain-final-result'), false);
});

test('a release holds the slot while its run has a node command that will not end', async () => {
  const run = realRuns.getRun('incoming')!;
  run.slotId = SLOT_ID;
  run.status = 'cancelled';
  slotRow.current_run_id = run.id;
  const node = connectSettlingNode('macpro', () => [
    { commandId: 'cmd-1', operation: 'process.exec', state: 'running' },
  ]);
  try {
    await assert.rejects(
      slotRelease({ slotId: SLOT_ID, expectedRunId: run.id }, emit),
      /stays held: Node commands on macpro-mm-1 have not closed out: process\.exec cmd-1/,
    );
    assert.equal(slotRow.lifecycle, 'held');
    assert.deepEqual(
      node.asked.map(({ runId }) => runId),
      [run.id],
    );
  } finally {
    node.disconnect();
  }
});
