// find-slot against real pool files, checkouts, run store and command execution. Only `xcrun` is
// replaced, by a script on PATH that prints this host's simulators and logs each call.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { PipelineSteps, type Run } from '@farmslot/protocol';

const root = await mkdtemp(path.join(tmpdir(), 'find-slot-devices-'));
const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const bin = path.join(root, 'bin');
const xcrunLog = path.join(root, 'xcrun.log');
Object.assign(process.env, {
  FARMSLOT_ROOT: root,
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_HOME: path.join(root, 'home'),
  PATH: `${bin}:${process.env.PATH}`,
});
for (const dir of ['bin', 'pool', 'projects', 'runs', 'home', 'repos'])
  await mkdir(path.join(root, dir));
for (const marker of ['CLAUDE.md', 'package.json', 'packages', 'schemas', 'scripts', 'services'])
  await symlink(path.join(checkout, marker), path.join(root, marker));
after(() => rm(root, { recursive: true, force: true }));

const git = (...args: string[]) => execFileSync('git', args, { stdio: 'ignore' });
const origin = path.join(root, 'origin');
git('init', '-b', 'main', origin);
git(
  '-C',
  origin,
  '-c',
  'user.name=t',
  '-c',
  'user.email=t@t',
  'commit',
  '--allow-empty',
  '-m',
  'x',
);

/** One pool per platform: slot id to the simulator it declares. */
const POOLS = {
  ios: { 'ios-broken': 'playground-1', 'ios-good': 'real-sim', 'ios-udid': 'UDID-1' },
  cli: { 'cli-1': 'playground-1' },
} as const;
const rows: Record<string, unknown>[] = [];
for (const [platform, slots] of Object.entries(POOLS)) {
  const project = `devices-${platform}`;
  await mkdir(path.join(root, 'projects', project));
  await writeFile(
    path.join(root, 'projects', project, 'project.json'),
    JSON.stringify({ name: project, default_branch: 'main', task_dir: 'tasks' }),
  );
  const entries = Object.entries(slots).map(([id, simulator]) => {
    const repo = path.join(root, 'repos', id);
    git('clone', origin, repo);
    rows.push({
      ...{ slot: id, machine: 'local', platform, project, enabled: true, dispatchable: true },
      ...{ lifecycle: 'ready', phase: null, agent: 'idle', branch: 'main', slot_epoch: 1 },
      ...{ current_run_id: null, ssh: 'OK' },
    });
    return { id, enabled: true, repo, resources: { 'ios-sim': { simulator } } };
  });
  await writeFile(
    path.join(root, 'pool', `${platform}.json`),
    JSON.stringify({ machine: 'local', host: 'localhost', project, platform, slots: entries }),
  );
}

// Source planning needs a source authority. Plans are replaced; what selection does with them is not.
const sources = await import('../sources/runtime.js');
let plannedSlots: string[] | undefined;
mock.module('../sources/runtime.js', {
  namedExports: {
    ...sources,
    planRunSourceSlots: async (run: Run) =>
      plannedSlots &&
      new Map(
        plannedSlots.map((slot) => [
          slot,
          {
            run,
            params: { project: run.project, flowType: 'dev', allowedSlots: run.allowedSlots },
            projectConfigs: {},
          },
        ]),
      ),
  },
});
const { createRun, deleteRun, getRun, updateRun, updateRunStep } = await import('../runs/store.js');
const { createEngineDecision, setEngineDecisionRuntime } = await import('./engine-decisions.js');
const { executeFindSlotStep } = await import('./find-slot-step.js');
const policy = await import('./dispatch-policy.js');
const { STEP_TO_STATUS } = await import('../run-lifecycle/step-status.js');
const { classifyFailureText } = await import('../core/failure-patterns.js');
const { loadFleetStatus, statusFile } = await import('../fleet/state.js');
const { loadSlotVars } = await import('../core/config.js');
const { admitSlotPrepare } = await import('../methods/slot/prepare-admission.js');

const runIds: string[] = [];

async function simulators(script: string): Promise<void> {
  await writeFile(path.join(bin, 'xcrun'), `#!/bin/sh\necho "$@" >> '${xcrunLog}'\n${script}\n`);
  await chmod(path.join(bin, 'xcrun'), 0o755);
}
const inventory = (...names: string[]) =>
  simulators(
    `echo '${JSON.stringify({
      devices: { ios: names.map((name) => ({ name, udid: 'UDID-1', isAvailable: true })) },
    })}'`,
  );
const xcrunCalls = async () =>
  (await readFile(xcrunLog, 'utf8')).split('\n').filter(Boolean).length;

async function findSlot(platform: keyof typeof POOLS, patch: Partial<Run> = {}): Promise<Run> {
  const { id } = createRun({
    project: `devices-${platform}`,
    flowType: 'dev',
    mode: 'autonomous',
    ticketOrPr: `DEVICE-${runIds.length + 1}`,
  });
  runIds.push(id);
  updateRun(id, { status: 'slot-finding', ...patch });
  updateRunStep(id, PipelineSteps.FIND_SLOT, { status: 'running' });
  await executeFindSlotStep(id, getRun(id)!, 0, {
    ...policy,
    broadcastFn: () => {},
    setRunFlags: () => {},
    createEngineDecision,
    requiresCollisionPrecheck: () => false,
    handleCollisionDecision: async () => 'create-new',
  });
  return getRun(id)!;
}

const claimedSlots = async () =>
  (await loadFleetStatus(true)).slots.filter((slot) => slot.currentRunId).map((slot) => slot.slot);

beforeEach(async () => {
  plannedSlots = undefined;
  setEngineDecisionRuntime({ broadcast: () => {}, stepToStatus: STEP_TO_STATUS });
  await writeFile(xcrunLog, '');
  await writeFile(statusFile, JSON.stringify({ checkedAt: new Date().toISOString(), slots: rows }));
  await loadFleetStatus(true);
});
afterEach(async () => {
  for (const id of runIds.splice(0)) {
    updateRun(id, { status: 'cancelled', completedAt: new Date().toISOString() });
    await deleteRun(id);
  }
});

const missing =
  /Simulator 'playground-1' not found on local\. Slot ios-broken declares it: create it on local/;

test('a pinned slot whose simulator is missing fails before any claim, naming it and its host', async () => {
  await inventory('real-sim');
  await assert.rejects(findSlot('ios', { slotId: 'ios-broken' }), (error: Error) => {
    assert.match(error.message, missing);
    assert.equal(classifyFailureText(error.message)?.patternId, 'slot-device-missing');
    return true;
  });
  assert.deepEqual(await claimedSlots(), []);
});

test('automatic selection takes the healthy sibling, by name or by udid', async () => {
  await inventory('real-sim');
  const run = await findSlot('ios', { allowedSlots: ['ios-broken', 'ios-good'] });
  assert.equal(run.slotId, 'ios-good');
  assert.deepEqual(await claimedSlots(), ['ios-good']);
  assert.equal(
    (await findSlot('ios', { allowedSlots: ['ios-broken', 'ios-udid'] })).slotId,
    'ios-udid',
  );
});

test('source-planned selection skips the broken slot too', { timeout: 5_000 }, async () => {
  await inventory('real-sim');
  plannedSlots = ['ios-broken', 'ios-good'];
  assert.equal((await findSlot('ios', { allowedSlots: plannedSlots })).slotId, 'ios-good');
});

test('a warm handoff to a slot whose simulator is gone fails before its claim', async () => {
  await inventory('real-sim');
  await assert.rejects(
    findSlot('ios', {
      slotId: 'ios-broken',
      engineState: { generation: 0, flags: { warmSessionReuse: true } },
    }),
    missing,
  );
  assert.deepEqual(await claimedSlots(), []);
});

test('prepare refuses a missing simulator at admission, except when it only binds a run', async () => {
  await inventory('real-sim');
  const vars = await loadSlotVars('ios-broken');
  const admit = (params: { bindRunId?: string; bindOnly?: boolean } = {}) =>
    admitSlotPrepare({
      params: { slotId: 'ios-broken', ...params },
      vars,
      signal: new AbortController().signal,
      stream: { step: () => {} },
    });
  await assert.rejects(admit(), missing);
  await admit({ bindRunId: 'some-run', bindOnly: true });
});

test('a queue pick inside a wider allowlist selects again instead of failing', async () => {
  await inventory('real-sim');
  const run = await findSlot('ios', {
    slotId: 'ios-broken',
    allowedSlots: ['ios-broken', 'ios-good'],
    queuedAt: new Date().toISOString(),
  });
  assert.equal(run.slotId, 'ios-good');
});

test('a run whose every slot misses its simulator fails with each reason', async () => {
  await inventory('something-else');
  await assert.rejects(
    findSlot('ios', { allowedSlots: ['ios-broken', 'ios-good'] }),
    /No devices-ios slot has its declared device: .*'playground-1' not found.*'real-sim' not found/,
  );
  assert.deepEqual(await claimedSlots(), []);
});

test('an inventory that cannot be read refuses nothing, and a cli slot is never checked', async () => {
  await simulators('echo broken >&2; exit 1');
  assert.equal((await findSlot('ios', { slotId: 'ios-broken' })).slotId, 'ios-broken');
  assert.ok((await xcrunCalls()) > 0);

  await writeFile(xcrunLog, '');
  assert.equal((await findSlot('cli')).slotId, 'cli-1');
  assert.equal(await xcrunCalls(), 0);
});
