import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import type { Run } from '@farmslot/protocol';

import '../../runtime/mock-pty.test-support.js';

// c616be16: pr-complete 12afdc85 chained update-branch c616be16, whose warm handoff delivered
// its prompt and then failed to claim the hold the parent's teardown had left for it.
const root = mkdtempSync(path.join(os.tmpdir(), 'warm-handoff-claim-'));
for (const name of ['pool', 'home', 'runs', 'repo', 'projects/proof', 'tasks/pr-complete/proof'])
  mkdirSync(path.join(root, name), { recursive: true });
Object.assign(process.env, {
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
});
after(() => rmSync(root, { recursive: true, force: true }));
const repo = path.join(root, 'repo');
const git = (...args: string[]) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
git('init', '-q', '-b', 'feature');
git(
  '-c',
  'user.name=Proof',
  '-c',
  'user.email=proof@example.invalid',
  'commit',
  '-q',
  '--allow-empty',
  '-m',
  'test: base',
);
const slotId = 'warm-claim-proof';
writeFileSync(
  path.join(root, 'pool/fixture.json'),
  JSON.stringify({
    machine: os.hostname(),
    host: 'localhost',
    project: 'proof',
    platform: 'cli',
    slots: [{ id: slotId, repo, session: 'proof' }],
  }),
);
writeFileSync(path.join(root, 'projects/proof/project.json'), JSON.stringify({ name: 'proof' }));
const taskFile = path.join(root, 'tasks/pr-complete/proof/TASK.md');
writeFileSync(taskFile, '# Warm claim proof\n');

/** The slot row, as the status file would hold it. */
let row: Record<string, unknown> = {};
/** Whether the slot changed hands right before the claim's write. */
let claimRefusal = () => false;
const store = await import('../../runs/store.js');
const core = await import('../../core/index.js');
mock.module('../../core/index.js', {
  namedExports: {
    ...core,
    readSlotRow: async () => ({ ...row }),
    readSlotField: async (_slot: string, field: string) =>
      field === 'current_run_id'
        ? (row.current_run_id ?? null)
        : ((
            { runner: 'claude', model: 'opus', current_flow_type: 'dev' } as Record<string, string>
          )[field] ?? null),
    claimSlotStatusIf: async (
      _slot: string,
      predicate: (slot: Readonly<Record<string, unknown>>) => boolean,
      fields: Record<string, unknown>,
    ) => {
      if (claimRefusal() || !predicate({ ...row })) return { claimed: false, epoch: null };
      const epoch = (Number(row.slot_epoch) || 0) + 1;
      row = { ...row, ...fields, slot_epoch: epoch };
      return { claimed: true, epoch };
    },
    updateSlotStatusIf: async (
      _slot: string,
      predicate: (slot: Readonly<Record<string, unknown>>) => boolean,
      fields: Record<string, unknown>,
    ) => {
      if (!predicate({ ...row })) return false;
      row = { ...row, ...fields };
      return true;
    },
  },
});
const tmux = await import('../../core/tmux.js');
mock.module('../../core/tmux.js', {
  namedExports: {
    ...tmux,
    resolveTmuxSession: async () => 'proof',
    resolveTmuxPaneId: async () => '%7',
  },
});
const fleet = await import('../../fleet/state.js');
mock.module('../../fleet/state.js', {
  namedExports: {
    ...fleet,
    loadFleetStatus: async () => ({
      slots: [{ slot: slotId, branch: 'feature', currentRunId: row.current_run_id ?? null }],
    }),
  },
});
const preview = await import('./preview.js');
mock.module('./preview.js', {
  namedExports: { ...preview, verifyBranchAffinityNudgeStillEligible: async () => null },
});
const hosted = await import('../../tasks/hosted-task-init.js');
mock.module('../../tasks/hosted-task-init.js', {
  namedExports: { ...hosted, verifyHostedTaskOnSlot: async () => undefined },
});
const lifecycle = await import('../../review/worker-lifecycle.js');
mock.module('../../review/worker-lifecycle.js', {
  namedExports: { ...lifecycle, isWorkerAlive: async () => true },
});
const sessions = await import('../../runners/session-process.js');
mock.module('../../runners/session-process.js', {
  namedExports: {
    ...sessions,
    resolveRetainedRunnerPane: async () => ({ target: 'proof:dev.0', window: 'dev', pane: '0' }),
    resolvePersistedRunnerSessionBinding: () => ({ ok: true, binding: null }),
  },
});
const registry = await import('../../runners/registry.js');
mock.module('../../runners/registry.js', {
  namedExports: { ...registry, sendRunnerInstructionSafely: async () => true },
});
// History written between the claim and the child's own context: where a restart can land.
let captureEpisode: (runId: string) => Promise<void> = async () => undefined;
const episodes = await import('../../run-lifecycle/episode-capture-effect.js');
mock.module('../../run-lifecycle/episode-capture-effect.js', {
  namedExports: { ...episodes, captureEpisodeAfterRelease: (id: string) => captureEpisode(id) },
});
const prompts = await import('../../runners/worker-prompt.js');
mock.module('../../runners/worker-prompt.js', {
  namedExports: { ...prompts, resolveWorkerNudgePrompt: async () => 'fixture task' },
});
const ack = await import('../../runners/prompt-delivery-evidence.js');
mock.module('../../runners/prompt-delivery-evidence.js', {
  namedExports: { ...ack, readLaunchAckSignalSnapshot: async () => null },
});
const checklist = await import('../../tasks/checklist-target.js');
mock.module('../../tasks/checklist-target.js', {
  namedExports: { ...checklist, clearWorkerSignalsForDispatch: async () => undefined },
});
const watcher = await import('../../tasks/watcher.js');
mock.module('../../tasks/watcher.js', {
  namedExports: {
    ...watcher,
    watchContext: async () => undefined,
    watchSlot: async () => undefined,
    unwatchContext: async () => undefined,
    unwatchSlot: async () => undefined,
  },
});
/** What the send sees and does: the row at the moment of delivery, and its outcome. */
const sends: Array<Record<string, unknown>> = [];
let onSend: () => { delivered: boolean } = () => ({ delivered: true });
const execute = await import('./execute.js');
mock.module('./execute.js', {
  namedExports: {
    ...execute,
    ensureWorkerRoleTarget: async () => 'proof:dev.0',
    isRunnerAliveInAnyPane: async () => true,
    enforceDispatchPressureGate: async () => undefined,
  },
});
// The dev-server restore boots slot resources; record who asks for it and on which row.
const restores: Array<{ runId: string; admitted: boolean }> = [];
/** What the restore does to the row or how it fails; default: the boot clears the marker. */
let onRestore: () => void = () => {
  row = { ...row, idle_devservers: null, idle_devserver_epoch: null };
};
const idle = await import('../../run-lifecycle/idle-devserver-service.js');
mock.module('../../run-lifecycle/idle-devserver-service.js', {
  namedExports: {
    ...idle,
    restoreIdleDevServers: async (
      _slot: string,
      runId: string,
      admits?: (slot: Readonly<Record<string, unknown>>) => boolean,
    ) => {
      restores.push({ runId, admitted: admits?.({ ...row }) ?? false });
      onRestore();
    },
  },
});
// The send itself: the runner adapters it drives are proved by their own live scenarios.
const reactivation = await import('../../runners/session-reactivation.js');
mock.module('../../runners/session-reactivation.js', {
  namedExports: {
    ...reactivation,
    deliverPromptWithRetainedFallback: async () => {
      sends.push({ ...row });
      const outcome = onSend();
      return outcome.delivered
        ? outcome
        : { delivered: false, disposition: 'hold', reason: 'fixture send refused' };
    },
  },
});
const warmModule: string = './warm-session-handoff.js?parent-hold-claim';
const { warmSessionHandoffDispatch } = (await import(
  warmModule
)) as typeof import('./warm-session-handoff.js');
const nudgeModule: string = './nudge.js?takeover-restart';
const { nudgeDispatch } = (await import(nudgeModule)) as typeof import('./nudge.js');
const { activeRunOnSlotReason, SLOT_CLAIM_REFUSED_CODE } = await import('./slot-scoring.js');

const parent = store.createRun({
  flowType: 'dev',
  project: 'proof',
  ticketOrPr: 'example/repo#1',
  runner: 'claude',
});
await store.persistRunNow(
  store.updateRun(parent.id, {
    slotId,
    status: 'done',
    agentContexts: [
      {
        id: 'dev',
        runId: parent.id,
        slotId,
        role: 'dev',
        label: 'Worker',
        status: 'idle',
        runner: 'claude',
        model: 'opus',
        modelQuestions: 'on',
      },
    ],
  }),
  'warm claim fixture',
);

async function chainedChild(t: { after: (fn: () => Promise<void>) => void }) {
  const child = store.createRun({
    flowType: 'pr-complete',
    project: 'proof',
    ticketOrPr: 'example/repo#1',
    runner: 'claude',
  });
  store.updateRun(child.id, {
    slotId,
    taskFile,
    parentRunId: parent.id,
    status: 'dispatching',
    engineState: { generation: 0, flags: { skipPrepare: true, warmSessionReuse: true } },
  });
  t.after(async () => {
    store.updateRun(child.id, { status: 'done' });
    await store.deleteRun(child.id);
  });
  return child;
}
const handoff = (runId: string, parentRunId = parent.id) =>
  warmSessionHandoffDispatch(
    {
      parentRunId,
      slotId,
      taskFile,
      runId,
      ticketOrPr: 'example/repo#1',
      flowType: 'pr-complete',
    },
    () => undefined,
  );
/** The hold P's teardown writes when its warm child is already active. */
const parentHold = (childId: string) => ({
  slot: slotId,
  slot_epoch: 9,
  lifecycle: 'held',
  phase: 'occupied',
  agent: 'idle',
  current_run_id: null,
  cleanup_run_id: parent.id,
  handoff_run_id: null,
  held_reason: activeRunOnSlotReason(childId),
  // P's idle cap stopped its dev server; the send restores it only for the slot's owner.
  idle_devserver_epoch: 9,
  idle_devservers: ['web'],
});

test("the child restores the idle dev server on its parent's hold, sends, then claims the slot", async (t) => {
  const child = await chainedChild(t);
  row = parentHold(child.id);
  sends.length = 0;
  restores.length = 0;
  onSend = () => ({ delivered: true });
  const result = await handoff(child.id);
  assert.equal(result.handedOff, true);
  assert.deepEqual(restores, [{ runId: child.id, admitted: true }]);
  assert.equal(sends.length, 1);
  const atSend = sends[0]!;
  assert.equal(
    atSend.current_run_id,
    null,
    "the parent's cleanup still owns the slot during the send",
  );
  assert.equal(atSend.cleanup_run_id, parent.id);
  assert.equal(atSend.idle_devservers, null, 'the dev server was restored before the send');
  assert.equal(row.current_run_id, child.id);
  assert.equal(row.lifecycle, 'busy');
  assert.equal(row.agent, 'working');
  // What the live worker started names the run that launched it, not the child.
  assert.deepEqual(
    store.getRun(child.id)?.agentContexts?.flatMap((context) => context.workerLaunchRunIds ?? []),
    [parent.id],
  );
  assert.equal(row.held_reason, null);
  assert.equal(row.cleanup_run_id, null);
});

/** What a restarted gateway reads back about the worker's launches. */
const launchesOnDisk = (runId: string) => {
  const saved: Run = JSON.parse(readFileSync(path.join(root, 'runs', `${runId}.json`), 'utf8'));
  return saved.agentContexts?.flatMap((context) => context.workerLaunchRunIds ?? []);
};
/** A parent still working on the slot, itself on a worker an earlier run launched. */
async function workingParent(t: { after: (fn: () => Promise<void>) => void }) {
  const owner = store.createRun({
    flowType: 'dev',
    project: 'proof',
    ticketOrPr: 'example/repo#1',
    runner: parent.metrics.runner ?? undefined,
  });
  const [worker] = store.getRun(parent.id)!.agentContexts!;
  store.updateRun(owner.id, {
    slotId,
    status: 'monitoring',
    agentContexts: [
      { ...worker!, runId: owner.id, status: 'working', workerLaunchRunIds: ['root'] },
    ],
  });
  t.after(async () => {
    store.updateRun(owner.id, { status: 'done' });
    await store.deleteRun(owner.id);
  });
  return owner;
}
const takeovers = {
  'warm handoff': (parentRunId: string, runId: string) => handoff(runId, parentRunId),
  nudge: (_parentRunId: string, runId: string) =>
    nudgeDispatch(
      { slotId, taskFile, runId, ticketOrPr: 'example/repo#1', flowType: 'pr-complete' },
      () => undefined,
    ),
};
for (const [caller, takeOver] of Object.entries(takeovers)) {
  test(`a restart right after the ${caller} claim still knows who launched the worker`, async (t) => {
    const owner = await workingParent(t);
    const child = await chainedChild(t);
    row = {
      slot: slotId,
      slot_epoch: 3,
      lifecycle: 'busy',
      phase: 'working',
      current_run_id: owner.id,
      handoff_run_id: child.id,
    };
    onSend = () => ({ delivered: true });
    let atRestart: unknown;
    captureEpisode = async (runId) => {
      // The gateway dies here: the claim is published, nothing after it runs.
      atRestart = {
        runId,
        agent: row.agent,
        owner: row.current_run_id,
        launches: launchesOnDisk(child.id),
      };
      throw new Error('gateway restarted');
    };
    t.after(async () => {
      captureEpisode = async () => undefined;
    });
    await assert.rejects(takeOver(owner.id, child.id), /gateway restarted/);
    assert.deepEqual(atRestart, {
      runId: owner.id,
      agent: 'working',
      owner: child.id,
      launches: ['root', owner.id],
    });
  });

  test(`a ${caller} whose claim is refused records no launch`, async (t) => {
    const owner = await workingParent(t);
    const child = await chainedChild(t);
    row = { slot: slotId, slot_epoch: 3, phase: 'working', current_run_id: owner.id };
    row.handoff_run_id = child.id;
    onSend = () => ({ delivered: true });
    let refusedWith: string[] | undefined;
    claimRefusal = () => {
      refusedWith = launchesOnDisk(child.id);
      return true;
    };
    t.after(async () => {
      claimRefusal = () => false;
    });
    await assert.rejects(takeOver(owner.id, child.id), { code: SLOT_CLAIM_REFUSED_CODE });
    assert.deepEqual(refusedWith, ['root', owner.id], 'recorded before the claim');
    assert.deepEqual(
      store.getRun(child.id)?.agentContexts?.flatMap((c) => c.workerLaunchRunIds ?? []),
      [],
    );
  });
}

test("a parent's hold that lands during the send is claimed after it", async (t) => {
  const child = await chainedChild(t);
  // P still owns the row when the handoff starts; its teardown holds the slot mid-send.
  row = {
    slot: slotId,
    slot_epoch: 3,
    lifecycle: 'busy',
    phase: 'working',
    current_run_id: parent.id,
  };
  sends.length = 0;
  onSend = () => {
    row = { ...parentHold(child.id), slot_epoch: 4 };
    return { delivered: true };
  };
  const result = await handoff(child.id);
  assert.equal(result.handedOff, true);
  assert.equal(row.current_run_id, child.id);
  assert.equal(row.held_reason, null);
  assert.equal(row.cleanup_run_id, null);
});

// Guards: the hold stays the parent's through the send, so a send that fails changes nothing.
for (const [what, send] of [
  ['does not land', () => ({ delivered: false })],
  [
    'throws',
    () => {
      throw new Error('send transport failed');
    },
  ],
] as const)
  test(`a send that ${what} leaves the parent's hold for its cleanup`, async (t) => {
    const child = await chainedChild(t);
    row = parentHold(child.id);
    onSend = send;
    if (what === 'throws') await assert.rejects(handoff(child.id), /send transport failed/);
    else assert.equal((await handoff(child.id)).handedOff, false);
    assert.equal(row.current_run_id, null);
    assert.equal(row.cleanup_run_id, parent.id);
    assert.equal(row.held_reason, activeRunOnSlotReason(child.id));
  });

for (const [what, blocked, message] of [
  [
    'a census hold',
    { held_reason: 'Process 4242 still uses the slot repository; slot teardown was skipped' },
    /remains occupied/,
  ],
  ['workspace recovery', { workspace_recovery: { step: 'reset' } }, /under workspace recovery/],
] as const)
  test(`${what} on the slot is refused before the prompt is sent`, async (t) => {
    const child = await chainedChild(t);
    row = { ...parentHold(child.id), ...blocked };
    sends.length = 0;
    await assert.rejects(handoff(child.id), message);
    assert.equal(sends.length, 0);
  });

// The one case left: a hold the child cannot claim appears during the send (named in the PR).
test('a slot that another run reserves during the send is still refused after it', async (t) => {
  const child = await chainedChild(t);
  row = parentHold(child.id);
  onSend = () => {
    row = { ...row, handoff_run_id: 'rival' };
    return { delivered: true };
  };
  // Reserved by another run, the row is no longer the parent's hold for this child.
  await assert.rejects(handoff(child.id), /remains occupied/);
  assert.equal(row.current_run_id, null, "the parent's cleanup still owns the slot");
  assert.equal(row.cleanup_run_id, parent.id);
});

test('a failed dev-server restore keeps the retained worker for the operator', async (t) => {
  const child = await chainedChild(t);
  row = parentHold(child.id);
  sends.length = 0;
  onRestore = () => {
    throw new Error('Slot is preparing or stopping its idle dev server; retry resume');
  };
  t.after(() => {
    onRestore = () => {
      row = { ...row, idle_devservers: null, idle_devserver_epoch: null };
    };
  });
  const result = await handoff(child.id);
  assert.equal(result.handedOff, false);
  assert.equal(!result.handedOff && result.disposition, 'hold');
  assert.match(!result.handedOff ? result.reason : '', /dev server restore .* retry resume/);
  assert.equal(sends.length, 0);
  assert.equal(row.cleanup_run_id, parent.id);
});

test('a slot that changes hands during the dev-server boot is refused before the send', async (t) => {
  const child = await chainedChild(t);
  row = parentHold(child.id);
  sends.length = 0;
  onRestore = () => {
    row = { ...row, idle_devservers: null, idle_devserver_epoch: null, handoff_run_id: 'rival' };
  };
  t.after(() => {
    onRestore = () => {
      row = { ...row, idle_devservers: null, idle_devserver_epoch: null };
    };
  });
  await assert.rejects(handoff(child.id), /remains occupied/);
  assert.equal(sends.length, 0);
});
