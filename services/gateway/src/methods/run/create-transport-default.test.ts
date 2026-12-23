// run.create and queue admission follow `farmslot config session-transport` through the real
// settings file, ownership policy, planner and store.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test, type TestContext } from 'node:test';

import type { EvalBlindTrial, Principal, RunCreateParams, SlotStatus } from '@farmslot/protocol';

const home = await mkdtemp(path.join(os.tmpdir(), 'run-transport-default-'));
process.env.FARMSLOT_HOME = home;
process.env.FARMSLOT_POOL_DIR = path.join(home, 'pool');
await mkdir(process.env.FARMSLOT_POOL_DIR);
await writeFile(
  path.join(process.env.FARMSLOT_POOL_DIR, 'transport-host.json'),
  JSON.stringify({
    machine: 'transport-host',
    project: 'farmslot-farm',
    platform: 'cli',
    host: 'localhost',
    ssh_user: 'dev',
    slots: [{ id: 'transport-1', enabled: false, repo: home, session: 'transport-1' }],
  }),
);
process.env.NODE_TEST_CONTEXT = '1';
process.env.FARMSLOT_DISABLE_RUN_ENGINE_START = '1';
process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'owner';
delete process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
after(() => rm(home, { recursive: true, force: true }));

const { writeSessionTransportSettings } = await import('../session-transport-settings.js');
const { createRun, deleteRun, getRun, updateRun } = await import('../../runs/store.js');
const { runWithSessionOriginator } = await import('../../security/work-originator.js');
const queue = await import('../../backlog/dispatch-queue.js');
const backlog = await import('../../backlog/store.js');
const { dispatchQueueAdd } = await import('../dispatch/queue.js');
const { runCreate } = await import('./create.js');
const { requireNativeProfileOwner } = await import('../../security/native-worker-owner.js');
const { setCachedFleetForTests } = await import('../../fleet/state.js');

const PROJECT = 'farmslot-farm';
const person = (id: string): Principal => ({
  id,
  subject: { type: 'person', displayName: id },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
});
const owner = person('owner');
const other = person('other');

beforeEach(() => writeSessionTransportSettings({ defaultTransport: 'native' }));

let issue = 40_000 + Math.floor(Math.random() * 20_000);
const nextTicket = () => `deeeed/farmslot#${++issue}`;

function dropRun(t: TestContext, runId: string): void {
  t.after(async () => {
    if (!getRun(runId)) return;
    updateRun(runId, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(runId);
  });
}

async function create(t: TestContext, extra: Partial<RunCreateParams> = {}, as = owner) {
  const { run } = await runWithSessionOriginator(as, () =>
    runCreate(
      {
        flowType: 'fix-bug',
        project: PROJECT,
        mode: 'autonomous',
        runner: 'claude',
        ticketOrPr: nextTicket(),
        ticketData: {
          source: 'github',
          title: 'Follow the transport default',
          description: 'Fixture',
          acceptanceCriteria: [],
          affectedArea: '',
          stepsToReproduce: [],
          screenshots: [],
          labels: [],
        },
        ...extra,
      },
      () => {},
    ),
  );
  dropRun(t, run.id);
  return run;
}

async function enqueue(
  t: TestContext,
  extra: { transport?: 'tmux' | 'native'; runner?: string; parentRunId?: string } = {},
  as = owner,
) {
  const { item } = await runWithSessionOriginator(as, () =>
    dispatchQueueAdd({
      flowType: 'dev',
      mode: 'autonomous',
      project: PROJECT,
      slotId: 'transport-1',
      runner: 'claude',
      ticketOrPr: nextTicket(),
      ...extra,
    }),
  );
  t.after(() => {
    if (queue.listItems().some((entry) => entry.id === item.id)) queue.removeItem(item.id);
  });
  return item;
}

const forbidden = (error: Error & { code?: string }) => error.code === 'AUTH_FORBIDDEN';

test('run.create and the queue default to native for the native owner', async (t) => {
  const run = await create(t);
  assert.equal(run.transport, 'native');
  assert.equal(run.nativeOwnerPrincipalId, 'owner');
  assert.equal((await enqueue(t)).transport, 'native');
});

test('a run that names no runner uses the project default runner', async (t) => {
  assert.equal((await create(t, { runner: undefined })).transport, 'native');
});

test('session-transport tmux keeps run.create and the queue on tmux', async (t) => {
  await writeSessionTransportSettings({ defaultTransport: 'tmux' });
  assert.equal((await create(t)).transport, 'tmux');
  assert.equal((await enqueue(t)).transport, 'tmux');
});

test('an explicit transport outranks the default and native still fails closed', async (t) => {
  assert.equal((await create(t, { transport: 'tmux' })).transport, 'tmux');
  assert.equal((await enqueue(t, { transport: 'tmux' })).transport, 'tmux');
  await assert.rejects(create(t, { transport: 'native' }, other), forbidden);
  await assert.rejects(enqueue(t, { transport: 'native' }, other), forbidden);
  await assert.rejects(
    create(t, { transport: 'native', runner: 'none' }),
    /no native transport: none/,
  );
  await writeSessionTransportSettings({ defaultTransport: 'tmux' });
  assert.equal((await create(t, { transport: 'native' })).transport, 'native');
});

test('a caller who does not own the native profile falls back to tmux', async (t) => {
  const run = await create(t, {}, other);
  assert.equal(run.transport, 'tmux');
  assert.equal(run.nativeOwnerPrincipalId, undefined);
  assert.equal((await enqueue(t, {}, other)).transport, 'tmux');
});

test('a blind capsule run stays on tmux', async (t) => {
  const blind: EvalBlindTrial = {
    version: 1,
    baseSha: 'a'.repeat(40),
    problemDigest: 'digest',
    referenceCommits: [],
    referencePatchId: 'patch',
    forbiddenInputs: [],
  };
  const run = await create(t, {
    engineState: {
      evalExperiment: {
        experimentId: 'e',
        experimentKey: 'e',
        experimentManifestPath: '/experiment.json',
        packagePath: '/package.json',
        candidateStrategyFingerprint: 'f',
        trialId: 't',
        blind,
      },
    },
  });
  assert.equal(run.transport, 'tmux');
});

test('a child keeps its parent transport whatever the default is', async (t) => {
  for (const [parentTransport, saved] of [
    ['tmux', 'native'],
    ['native', 'tmux'],
    [undefined, 'native'],
  ] as const) {
    await writeSessionTransportSettings({ defaultTransport: saved });
    const ticketOrPr = nextTicket();
    const parent = runWithSessionOriginator(owner, () =>
      createRun({
        flowType: 'fix-bug',
        project: PROJECT,
        runner: 'claude',
        ticketOrPr,
        ...(parentTransport ? { transport: parentTransport } : {}),
      }),
    );
    dropRun(t, parent.id);
    updateRun(parent.id, { status: 'done', completedAt: new Date().toISOString() });
    const child = await create(t, { parentRunId: parent.id, familyId: parent.familyId });
    assert.equal(child.transport, parentTransport, `${parentTransport} parent, ${saved} default`);
  }
});

test('backlog enqueue pins the default, and an update by a non-owner falls back', async (t) => {
  backlog.initBacklogStore(() => {});
  const { item } = await backlog.createBacklogItem(
    {
      project: PROJECT,
      title: 'Transport default fixture',
      sourceKind: 'manual',
      flowType: 'dev',
      status: 'ready',
      runner: 'claude',
    },
    { kind: 'principal', principalId: 'owner' },
  );
  const { queueItem } = await backlog.enqueueBacklogItem({ itemId: item.id });
  t.after(async () => {
    await queue.removeQueueItemInternalNow(queueItem.id, 'test-cleanup');
    await backlog.deleteBacklogItem(item.id);
  });
  assert.equal(queueItem.transport, 'native');
  assert.equal('transportDefaulted' in queueItem, false, 'the marker stays off the wire');
  const updated = queue.updateItem(
    { itemId: queueItem.id, priority: 3 },
    { kind: 'principal', principalId: 'other' },
  );
  assert.equal(updated.transport, 'tmux');
});

test('a new author does not move an explicit native row or a native-only runner', async (t) => {
  const { makeNativeOnly } = await import('../../runners/native-only-runner.test-support.js');
  const runner = makeNativeOnly(t, 'codex');
  for (const extra of [{ transport: 'native' as const }, { runner }]) {
    const item = await enqueue(t, extra);
    const updated = queue.updateItem(
      { itemId: item.id, priority: 3 },
      { kind: 'principal', principalId: 'other' },
    );
    assert.equal(updated.transport, 'native');
  }
});

test('a follow-up flow row leaves its transport to run creation', async () => {
  const { queueTransportDefault } = await import('../../runs/worker-transport-default.js');
  const row = { project: PROJECT, runner: 'claude', ticketOrPr: nextTicket() };
  assert.equal(await queueTransportDefault({ ...row, flowType: 'pr-complete' }), undefined);
  assert.equal(await queueTransportDefault({ ...row, flowType: 'qa' }), undefined);
  assert.deepEqual(await queueTransportDefault({ ...row, flowType: 'dev' }), {
    transport: 'native',
  });
});

function recordSlotRunner(t: TestContext, runner: string | null): void {
  const slot: SlotStatus = {
    slot: 'transport-1',
    machine: 'transport-host',
    platform: 'cli',
    project: PROJECT,
    health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: '-' },
    branch: 'main',
    agent: 'idle',
    enabled: true,
    dispatchable: true,
    lifecycle: 'ready',
    phase: null,
    warm: false,
    taskId: null,
    taskFile: null,
    currentRunId: null,
    currentFlowType: null,
    currentTicketOrPr: null,
    currentMode: null,
    currentFamilyId: null,
    currentLane: null,
    currentVariant: null,
    dispatchedAt: null,
    completedAt: null,
    runner,
    model: null,
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
  };
  setCachedFleetForTests({
    checkedAt: new Date().toISOString(),
    slots: [slot],
    summary: {
      total: 1,
      ready: 1,
      busy: 0,
      held: 0,
      manual: 0,
      disabled: 0,
      blocked: 0,
      warmCount: 0,
    },
  });
  t.after(() => setCachedFleetForTests(null));
}

test('an unnamed runner stays on tmux when a candidate slot records one without native', async (t) => {
  const unnamed = { runner: undefined };
  recordSlotRunner(t, 'none');
  assert.equal((await create(t, { ...unnamed, slotId: 'transport-1' })).transport, 'tmux');
  assert.equal((await create(t, { ...unnamed, allowedSlots: ['transport-1'] })).transport, 'tmux');
  assert.equal((await create(t, unnamed)).transport, 'tmux');
  assert.equal((await create(t, { slotId: 'transport-1' })).transport, 'native');
  recordSlotRunner(t, 'codex');
  assert.equal((await create(t, { ...unnamed, slotId: 'transport-1' })).transport, 'native');
});

/** Attaches the dispatcher only now, so rows wait out whatever changed since they were queued. */
async function dispatchQueuedRows(t: TestContext, count: number) {
  const dispatched = new Map<string, string | undefined>();
  queue.initDispatchQueue(
    () => {},
    async (item, _claim, callerRequest) => {
      assert.equal(callerRequest?.transport, item.transport, 'a replan sees the same transport');
      dispatched.set(item.id, item.transport);
    },
  );
  t.after(() => queue.resetDispatchQueueForTests());
  for (let pass = 0; pass < count; pass += 1) await queue.tryDispatchNext();
  assert.equal(dispatched.size, count, 'every row was dispatched');
  return dispatched;
}

test('dispatch moves a defaulted unnamed row to tmux for a slot whose runner has no native', async (t) => {
  const [unnamed, named] = [await enqueue(t, { runner: undefined }), await enqueue(t)];
  assert.equal(unnamed.transport, 'native');
  recordSlotRunner(t, 'none');
  const dispatched = await dispatchQueuedRows(t, 2);
  assert.equal(dispatched.get(unnamed.id), 'tmux');
  assert.equal(dispatched.get(named.id), 'native');
});

test('dispatch moves a defaulted row to tmux once its author stops owning native', async (t) => {
  const [defaulted, explicit] = [await enqueue(t), await enqueue(t, { transport: 'native' })];
  assert.equal(defaulted.transport, 'native');
  recordSlotRunner(t, null);
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'other';
  t.after(() => {
    process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'owner';
  });
  const dispatched = await dispatchQueuedRows(t, 2);
  assert.equal(dispatched.get(defaulted.id), 'tmux');
  assert.equal(dispatched.get(explicit.id), 'native', 'an explicit row is refused, never moved');
});

test('ownership lost while the run is created requeues a defaulted row for tmux', async (t) => {
  const row = await enqueue(t);
  recordSlotRunner(t, null);
  const attempts: (string | undefined)[] = [];
  queue.initDispatchQueue(
    () => {},
    async (item) => {
      attempts.push(item.transport);
      if (attempts.length > 1) return;
      process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'other';
      requireNativeProfileOwner('owner');
    },
  );
  t.after(async () => {
    process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'owner';
    await queue.resetDispatchQueueForTests();
  });
  await queue.tryDispatchNext();
  assert.equal(queue.listItems().find((item) => item.id === row.id)?.status, 'queued');
  await queue.tryDispatchNext();
  assert.deepEqual(attempts, ['native', 'tmux']);
});

test('a child whose runner lacks the inherited transport uses its own', async (t) => {
  await writeSessionTransportSettings({ defaultTransport: 'tmux' });
  const parent = await create(t, { flowType: 'dev' });
  assert.equal(parent.transport, 'tmux');
  const child = { parentRunId: parent.id };
  const { makeNativeOnly } = await import('../../runners/native-only-runner.test-support.js');
  const runner = makeNativeOnly(t, 'codex');
  assert.equal((await enqueue(t, { ...child, runner })).transport, 'native');
  assert.equal((await enqueue(t, child)).transport, 'tmux');
  await writeSessionTransportSettings({ defaultTransport: 'native' });
  const native = await create(t, { flowType: 'dev' });
  assert.equal((await enqueue(t, { parentRunId: native.id, runner: 'none' })).transport, 'tmux');
});
