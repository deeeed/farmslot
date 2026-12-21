// Zero mocks: the real run store, fleet status file, pool files, find-slot step, engine
// decisions, inbox and restart recovery, on an isolated farm root.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  type NodeLinkUnsettledCommand,
  PipelineSteps,
  type Run,
  type RunStatus,
} from '@farmslot/protocol';

const root = await mkdtemp(path.join(tmpdir(), 'slot-queue-wait-'));
const project = 'queue-proof';
const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
Object.assign(process.env, {
  FARMSLOT_ROOT: root,
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_HOME: path.join(root, 'home'),
});
for (const dir of ['pool', `projects/${project}`, 'runs', 'home'])
  await mkdir(path.join(root, dir), { recursive: true });
for (const marker of ['CLAUDE.md', 'package.json', 'packages', 'schemas', 'scripts', 'services'])
  await symlink(path.join(checkout, marker), path.join(root, marker));
await writeFile(
  path.join(root, `projects/${project}/project.json`),
  JSON.stringify({ name: project, default_branch: 'main', task_dir: 'tasks' }),
);
for (const [machine, slotIds] of [
  ['local', ['q-1', 'q-2']],
  ['other-node', ['o-1']],
] as const)
  await writeFile(
    path.join(root, `pool/${machine}.json`),
    JSON.stringify({
      machine,
      host: 'localhost',
      project,
      platform: 'cli',
      slots: slotIds.map((id) => ({ id, enabled: true, repo: path.join(root, id) })),
    }),
  );

const { deriveRunLifecycleView, runDisplayStatus, runListRow, runSlotQueueWait } =
  await import('@farmslot/protocol');
const { createRun, deleteRun, getRun, updateRun, updateRunStep } = await import('../runs/store.js');
const {
  createEngineDecision,
  hasEngineDecisionWaiter,
  resolveEngineDecision,
  setEngineDecisionRuntime,
} = await import('./engine-decisions.js');
const { executeFindSlotStep } = await import('./find-slot-step.js');
const policy = await import('./dispatch-policy.js');
const { STEP_TO_STATUS } = await import('../run-lifecycle/step-status.js');
const { resourceRevisions } = await import('../resources/revisions.js');
const { decisionList } = await import('../methods/decisions.js');
const { runResolveDecision } = await import('../methods/run.js');
const { loadFleetStatus, statusFile } = await import('../fleet/state.js');
const { connectSettlingNode } = await import('../fleet/settling-node.test-support.js');
const { updateMachineMetrics } = await import('../fleet/node-health.js');

interface SlotRow {
  slot: string;
  [field: string]: unknown;
}
const slotRow = (slot: string, fields: Record<string, unknown> = {}): SlotRow => ({
  slot,
  machine: 'local',
  platform: 'cli',
  project,
  enabled: true,
  dispatchable: true,
  lifecycle: 'ready',
  phase: null,
  agent: 'idle',
  branch: 'main',
  current_run_id: null,
  slot_epoch: 1,
  ssh: 'OK',
  ...fields,
});
const heldBy = (slot: string, run: Run, fields: Record<string, unknown> = {}) =>
  slotRow(slot, {
    lifecycle: 'busy',
    phase: 'working',
    agent: 'working',
    current_run_id: run.id,
    ...fields,
  });

async function writeFleet(...slots: SlotRow[]): Promise<void> {
  await writeFile(statusFile, JSON.stringify({ checkedAt: new Date().toISOString(), slots }));
  const fleet = await loadFleetStatus(true);
  assert.deepEqual(
    fleet.slots.map((row) => row.slot),
    slots.map((row) => row.slot),
    'find-slot reads these slots',
  );
}

const events: string[] = [];
const broadcast = (event: string) => void events.push(event);
const runIds: string[] = [];
const settled: Promise<unknown>[] = [];

function newRun(status: RunStatus, patch: Partial<Run> = {}): Run {
  const run = createRun({
    project,
    flowType: 'dev',
    mode: 'autonomous',
    ticketOrPr: `QUEUE-${runIds.length + 1}`,
  });
  runIds.push(run.id);
  return updateRun(run.id, { status, ...patch });
}

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `Timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

const openPicker = (runId: string) =>
  getRun(runId)!.decisions.find((d) => d.type === 'engine_no_suitable_slot' && !d.resolvedAt);

const inboxIds = async () => (await decisionList()).decisions.map((decision) => decision.id);

/** Start find-slot for a new run and wait for its picker decision. */
async function findSlot(patch: Partial<Run> = {}): Promise<Run> {
  const run = newRun('slot-finding', { allowedSlots: ['q-1'], ...patch });
  return resumeFindSlot(run);
}

async function resumeFindSlot(run: Run): Promise<Run> {
  updateRunStep(run.id, PipelineSteps.FIND_SLOT, {
    status: 'running',
    startedAt: new Date().toISOString(),
  });
  const step = executeFindSlotStep(run.id, getRun(run.id)!, 0, {
    ...policy,
    broadcastFn: broadcast,
    setRunFlags: () => {},
    createEngineDecision,
    requiresCollisionPrecheck: () => false,
    handleCollisionDecision: async () => 'create-new',
  }).catch((error: Error) => error);
  settled.push(step);
  await Promise.race([
    until(() => {
      const picker = openPicker(run.id);
      return !!picker && hasEngineDecisionWaiter(picker.id);
    }, 'the slot picker opens'),
    step.then((result) => {
      throw result instanceof Error ? result : new Error('find-slot ended without a picker');
    }),
  ]);
  return getRun(run.id)!;
}

beforeEach(() => {
  events.length = 0;
  setEngineDecisionRuntime({ broadcast, stepToStatus: STEP_TO_STATUS });
});

afterEach(async () => {
  for (const id of runIds) {
    for (const decision of getRun(id)?.decisions ?? [])
      if (hasEngineDecisionWaiter(decision.id)) resolveEngineDecision(decision.id, 'abort');
  }
  await Promise.all(settled.splice(0));
  for (const id of runIds.splice(0)) {
    updateRun(id, { status: 'cancelled', completedAt: new Date().toISOString() });
    await deleteRun(id);
  }
});

after(() => rm(root, { recursive: true, force: true }));

function assertBlocked(run: Run): void {
  assert.equal(run.status, 'blocked');
  assert.equal(runSlotQueueWait(run), undefined);
  assert.equal(runDisplayStatus(run), 'blocked');
  assert.equal(deriveRunLifecycleView(run).tone, 'warn');
  assert.ok(events.includes('run.decision.new'), 'an operator is asked to act');
}

test('a run waiting for an allowed slot another run works in is queued, not blocked', async () => {
  const holder = newRun('monitoring', { slotId: 'q-1' });
  await writeFleet(heldBy('q-1', holder), slotRow('q-2'));
  const run = await findSlot();

  assert.equal(run.status, 'slot-finding');
  assert.deepEqual(runSlotQueueWait(run), {
    slots: [{ slotId: 'q-1', runId: holder.id }],
    total: 1,
  });
  // A run.list row shows the same status as the run itself.
  for (const shown of [run, runListRow(run)]) {
    assert.equal(runDisplayStatus(shown), 'Queued');
    assert.equal(deriveRunLifecycleView(shown).activityLabel, 'Queued: waiting for q-1');
    assert.equal(deriveRunLifecycleView(shown).tone, 'muted');
  }
  const picker = openPicker(run.id)!;
  assert.deepEqual(
    picker.actions.map((action) => action.id),
    ['pick', 'retry', 'abort'],
  );
  assert.equal((await inboxIds()).includes(picker.id), false, 'no inbox entry or badge');
  assert.equal(events.includes('run.decision.new'), false, 'no operator notification');
});

for (const [name, fields] of [
  ['disabled in its pool', { enabled: false }],
  ['disabled', { lifecycle: 'disabled' }],
  ['in manual mode', { lifecycle: 'manual' }],
  ['offline', { ssh: 'FAIL' }],
  ['unloadable', { config_error: 'pool entry is invalid' }],
  ['unable to prepare', { repo_blocker: 'main is checked out elsewhere' }],
] as const)
  test(`a held slot that is ${name} blocks the run`, async () => {
    const holder = newRun('monitoring', { slotId: 'q-1' });
    await writeFleet(heldBy('q-1', holder, fields));
    const run = await findSlot();
    assertBlocked(run);
    assert.ok((await inboxIds()).includes(openPicker(run.id)!.id));
  });

test('an allowed slot missing from the fleet blocks the run', async () => {
  await writeFleet(slotRow('q-2'));
  assertBlocked(await findSlot({ allowedSlots: ['q-9'] }));
});

test('a manual slot blocks the run', async () => {
  await writeFleet(slotRow('q-1', { lifecycle: 'manual' }));
  assertBlocked(await findSlot());
});

test('a slot whose run waits for a person blocks the run', async () => {
  const holder = newRun('human-gating', { slotId: 'q-1' });
  await writeFleet(heldBy('q-1', holder, { phase: 'review-gate' }));
  assertBlocked(await findSlot());
});

test('a busy slot on a node under the dispatch disk floor blocks the run', async () => {
  const reportFreeDisk = (gigabytes: number, ageMs: number) =>
    updateMachineMetrics('other-node', {
      cpuPercent: 5,
      memoryPercent: 5,
      memoryUsedGb: 1,
      memoryTotalGb: 16,
      diskPercent: 50,
      loadAvg1: 0,
      loadAvg5: 0,
      collectedAt: new Date(Date.now() - ageMs).toISOString(),
      diskFreeBytes: gigabytes * 1e9,
      diskTotalBytes: 1000 * 1e9,
      diskUsedPercent: 50,
    });
  const previous = process.env.FARMSLOT_DISPATCH_DISK_FLOOR_GB;
  process.env.FARMSLOT_DISPATCH_DISK_FLOOR_GB = '50';
  try {
    const holder = newRun('monitoring', { slotId: 'o-1' });
    // The manual slot's node has room, so find-slot waits instead of refusing the run.
    await writeFleet(
      heldBy('o-1', holder, { machine: 'other-node' }),
      slotRow('q-1', { lifecycle: 'manual' }),
    );
    reportFreeDisk(400, 2000);
    const run = await findSlot({ allowedSlots: ['o-1', 'q-1'] });
    assert.equal(runSlotQueueWait(run)?.slots[0]?.slotId, 'o-1');

    // The metrics sample itself wakes the wait, as a node's push does.
    reportFreeDisk(20, 1000);
    await until(() => getRun(run.id)!.status === 'blocked', 'the full node ends the queue');
    assertBlocked(getRun(run.id)!);
  } finally {
    if (previous === undefined) delete process.env.FARMSLOT_DISPATCH_DISK_FLOOR_GB;
    else process.env.FARMSLOT_DISPATCH_DISK_FLOOR_GB = previous;
  }
});

test('a slot whose worker is parked on its operator blocks the run until the worker resumes', async () => {
  const waitingForOperator = {
    who: 'operator',
    reason: 'Answer the question',
    since: new Date().toISOString(),
    contextId: 'worker',
    attemptId: 'attempt-1',
  };
  const holder = newRun('monitoring', { slotId: 'q-1', waitingForOperator });
  await writeFleet(heldBy('q-1', holder));
  const run = await findSlot();
  assertBlocked(run);

  updateRun(holder.id, { waitingForOperator: undefined });
  resourceRevisions.advance({ family: 'run', runId: holder.id });
  await until(() => !!runSlotQueueWait(getRun(run.id)!), 'the resumed worker queues the run');
});

test('a holder that reaches its human gate turns the queue into a block, and back', async () => {
  const holder = newRun('monitoring', { slotId: 'q-1' });
  await writeFleet(heldBy('q-1', holder));
  const run = await findSlot();
  assert.equal(run.status, 'slot-finding');

  updateRun(holder.id, { status: 'human-gating' });
  resourceRevisions.advance({ family: 'run', runId: holder.id });
  await until(() => getRun(run.id)!.status === 'blocked', 'the queue becomes a block');
  assertBlocked(getRun(run.id)!);

  updateRun(holder.id, { status: 'fixing' });
  resourceRevisions.advance({ family: 'run', runId: holder.id });
  await until(() => !!runSlotQueueWait(getRun(run.id)!), 'the block becomes a queue');
  assert.equal(
    getRun(run.id)!.decisions.filter((decision) => !decision.resolvedAt).length,
    1,
    'one open picker',
  );
});

test('a finished holder keeps the run queued while its slot is released', async () => {
  const holder = newRun('monitoring', { slotId: 'q-1' });
  await writeFleet(heldBy('q-1', holder));
  const run = await findSlot();
  updateRun(holder.id, { status: 'done', completedAt: new Date().toISOString() });
  await writeFleet(heldBy('q-1', holder, { phase: 'releasing', agent: 'idle' }));
  resourceRevisions.advance({ family: 'slot', slotId: 'q-1' });
  await until(() => {
    const queue = runSlotQueueWait(getRun(run.id)!);
    return queue !== undefined && queue.slots[0]!.runId === undefined;
  }, 'the release is observed');
  assert.equal(events.includes('run.decision.new'), false);
  assert.equal(runDisplayStatus(getRun(run.id)!), 'Queued');
});

test('a queued run can be aborted from its picker', async () => {
  const holder = newRun('monitoring', { slotId: 'q-1' });
  await writeFleet(heldBy('q-1', holder));
  const run = await findSlot();
  const result = settled.at(-1)!;
  await runResolveDecision(
    { runId: run.id, decisionId: openPicker(run.id)!.id, actionId: 'abort' },
    broadcast,
  );
  const error = await result;
  assert.ok(error instanceof Error);
  assert.match(error.message, /Aborted: no suitable slot/);
});

test('find-slot after a gateway restart closes the picker the old process left open', async () => {
  const holder = newRun('monitoring', { slotId: 'q-1' });
  await writeFleet(heldBy('q-1', holder));
  const run = newRun('slot-finding', {
    allowedSlots: ['q-1'],
    decisions: [
      {
        id: 'left-open',
        type: 'engine_no_suitable_slot',
        title: 'Picker of the previous process',
        description: '',
        actions: [],
        createdAt: new Date().toISOString(),
        payload: {
          kind: 'slot_picker',
          project,
          candidates: [],
          reason: 'no_free_slots',
          queue: { slots: [{ slotId: 'q-1', runId: holder.id }], total: 1 },
        },
      },
    ],
  });
  const resumed = await resumeFindSlot(run);
  assert.equal(
    resumed.decisions.find((decision) => decision.id === 'left-open')?.resolvedAction,
    'superseded',
  );
  assert.equal(resumed.decisions.filter((decision) => !decision.resolvedAt).length, 1);
  assert.equal(runDisplayStatus(resumed), 'Queued');
});

test('a ready slot whose node still runs an earlier command is not claimed, and is offered once it ends', async () => {
  let finish = (_left: NodeLinkUnsettledCommand[]) => {};
  const watching = new Promise<NodeLinkUnsettledCommand[]>((resolve) => (finish = resolve));
  const open = [{ commandId: 'cmd-1', operation: 'process.exec', state: 'running' as const }];
  let calls = 0;
  const node = connectSettlingNode('local', (params) => {
    if (params.resourceId !== 'q-1') return [];
    return ++calls === 1 ? open : watching;
  });
  try {
    const origin = path.join(root, 'origin');
    execFileSync('git', ['init', '-q', '-b', 'main', origin]);
    const commit = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x'];
    execFileSync('git', ['-C', origin, ...commit, '--allow-empty', '--no-gpg-sign']);
    execFileSync('git', ['clone', '-q', origin, path.join(root, 'q-1')]);
    const holder = newRun('monitoring', { slotId: 'q-2' });
    await writeFleet(slotRow('q-1'), heldBy('q-2', holder));
    const run = await findSlot({ allowedSlots: ['q-1', 'q-2'] });
    const waitReason = run.steps.find((step) => step.name === 'find-slot')?.inputs
      ?.slotClaimWaitReason;
    assert.ok(
      String(waitReason).includes(
        'Lost slot q-1: Node commands on q-1 have not closed out: process.exec cmd-1',
      ),
      String(waitReason),
    );
    assert.match(openPicker(run.id)!.description, /q-1 \(being released, serviced or closing out/);
    assert.equal(runDisplayStatus(run), 'Queued');
    const row = (await loadFleetStatus(true)).slots.find((slot) => slot.slot === 'q-1');
    assert.equal(row?.currentRunId ?? null, null, 'the slot was never bound');
    assert.equal(row?.lifecycle, 'ready');

    finish([]);
    await settled.at(-1);
    const claimed = (await loadFleetStatus(true)).slots.find((slot) => slot.slot === 'q-1');
    assert.equal(claimed?.currentRunId, run.id, 'the wait resumes and claims it');
  } finally {
    finish([]);
    node.disconnect();
  }
});
