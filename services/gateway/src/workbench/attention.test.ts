// ADR-080 A5.1: an answer reaches its target only while that target still asks the same thing.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';

import type {
  Run,
  RunDecision,
  SlotStatus,
  TmuxWorkerSummary,
  WorkbenchAttentionAction,
  WorkbenchGetResult,
} from '@farmslot/protocol';

import { runtimeCapabilityRetryClean } from '../methods/shared-device-admin.js';
import { setSessionLinksDirForTests } from '../native-control/session-links.js';
import { autoTmuxLinksByChat } from '../native-control/session-tmux-links.js';
import { buildRunRecord } from '../runs/store.js';
import { registerRuntimeCapabilityRegistry } from '../runtime-capabilities/registry-handle.js';
import {
  acquireShared,
  DEVICE,
  sharedFixture,
} from '../runtime-capabilities/shared-devices/fixture.test-support.js';
import { createGatewayAuthRuntime } from '../security/auth.js';

import type { AttentionPorts } from './attention.js';
import {
  setWorkbenchLiveSourcesForTests,
  workbenchAttentionResolve,
  workbenchGet,
} from './service.js';

const home = mkdtempSync(path.join(os.tmpdir(), 'workbench-attention-'));
process.env.FARMSLOT_HOME = home;
setSessionLinksDirForTests(path.join(home, 'links'));
after(() => {
  setWorkbenchLiveSourcesForTests(undefined);
  setSessionLinksDirForTests(undefined);
  rmSync(home, { recursive: true, force: true });
});

const ADMIN = createGatewayAuthRuntime({ FARMSLOT_HOME: home }).writer.createPrincipal(
  { type: 'person', displayName: 'admin' },
  [{ role: 'admin', scope: { kind: 'global' } }],
  'attention-admin',
);
const refused = (code: string) => (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === code;

let sent: unknown[] = [];
const ports: AttentionPorts = {
  respond: async (params) => sent.push(['respond', params]),
  resolveDecision: async (params) => sent.push(['decision', params]),
  retryClean: (params, expected) => runtimeCapabilityRetryClean(params, ADMIN, () => 0, expected),
};
beforeEach(() => {
  sent = [];
});

function decision(extra: Partial<RunDecision> = {}): RunDecision {
  return {
    id: 'decision-1',
    type: 'monitor_stuck',
    title: 'The worker stopped',
    description: 'Start it again?',
    actions: [{ id: 'restart', label: 'Restart', style: 'primary' }],
    createdAt: '2026-12-20T10:00:00.000Z',
    ...extra,
  };
}

function run(id: string, extra: Partial<Run> = {}): Run {
  return {
    ...buildRunRecord({ flowType: 'dev', project: 'pack', ticketOrPr: `T-${id}` }),
    id,
    status: 'monitoring',
    ...extra,
  };
}

const SLOT: SlotStatus = {
  slot: 'slot-a',
  machine: 'm',
  platform: 'cli',
  project: 'pack',
  health: { ssh: 'OK', devserver: 'OK', device: 'OK', cdp: 'OK', fixtures: 'OK' },
  branch: 'main',
  session: 'slot-a-tmux',
  repo: '.',
  linkedWorktree: false,
  agent: 'idle',
  enabled: true,
  dispatchable: false,
  lifecycle: 'manual',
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
  runner: null,
  model: null,
  deviceName: null,
  taskPhase: null,
  taskStepProgress: null,
  resourceRollup: 'none',
};

function sources(
  runs: () => Run[],
  extra: Parameters<typeof setWorkbenchLiveSourcesForTests>[0] = {},
) {
  setWorkbenchLiveSourcesForTests({
    runs,
    liveNativeSessions: async () => [],
    copilotSession: async () => null,
    tmuxWorkers: async () => [],
    capabilitySnapshot: async () => ({ version: 1, leases: [], proofPlans: {}, events: [] }),
    prMonitors: () => [],
    slots: async () => [SLOT],
    ...extra,
  });
}

const get = (key: string) => workbenchGet({ key }, ADMIN);
const actionOf = ({ record }: WorkbenchGetResult): WorkbenchAttentionAction => {
  const action = record.attention.direct?.action;
  assert.ok(action);
  return action;
};
const answer = (action: WorkbenchAttentionAction, extra: Record<string, unknown> = {}) =>
  workbenchAttentionResolve({ key: 'run:run-a', action, ...extra }, ADMIN, ports);

test('a run decision is answered once for the decision that was shown', async () => {
  let current = run('run-a', { decisions: [decision()] });
  sources(() => [current]);
  const shown = await get('run:run-a');
  assert.deepEqual(shown.detail.attention, {
    kind: 'run-decision',
    title: 'The worker stopped',
    description: 'Start it again?',
    actions: decision().actions,
  });
  const action = actionOf(shown);

  await assert.rejects(answer(action, { actionId: 'delete' }), refused('INVALID_PARAMS'));
  assert.deepEqual(await answer(action, { actionId: 'restart' }), { resolved: true });
  assert.deepEqual(sent, [
    ['decision', { runId: 'run-a', decisionId: 'decision-1', actionId: 'restart' }],
  ]);

  sent = [];
  const resolvedAt = '2026-12-20T10:01:00.000Z';
  current = run('run-a', {
    decisions: [decision({ resolvedAt }), decision({ id: 'decision-2' })],
  });
  await assert.rejects(answer(action, { actionId: 'restart' }), refused('ATTENTION_CHANGED'));
  current = run('run-a', { decisions: [decision({ resolvedAt })] });
  await assert.rejects(answer(action, { actionId: 'restart' }), refused('ATTENTION_CHANGED'));
  assert.deepEqual(sent, [], 'nothing reaches a target that moved on');
});

test('a run of another principal offers nothing to answer', async () => {
  sources(() => [run('run-a', { createdByPrincipalId: 'someone-else', decisions: [decision()] })]);
  const shown = await get('run:run-a');
  assert.equal(shown.record.foreignRedacted, true);
  assert.equal(shown.record.attention.direct?.action, undefined);
  const action = { kind: 'decision', decisionId: 'decision-1' } as const;
  await assert.rejects(answer(action, { actionId: 'restart' }), refused('NOT_FOUND'));
  assert.deepEqual(sent, []);
});

test('a gate with material to review is only answered on the run page', async () => {
  const gate = decision({
    type: 'engine_ready_gate',
    payload: {
      kind: 'app_binding_mismatch',
      slotId: 'slot-a',
      runApp: 'wallet',
      slotApp: 'other',
      source: 'slot',
    },
  });
  sources(() => [run('run-a', { status: 'human-gating', decisions: [gate] })]);
  const shown = await get('run:run-a');
  assert.equal(shown.record.attention.direct?.reason, 'gate');
  assert.ok(shown.detail.attention?.kind === 'run-decision');
  assert.deepEqual(shown.detail.attention.actions, []);
  await assert.rejects(
    answer(actionOf(shown), { actionId: 'restart' }),
    refused('REVIEW_REQUIRED'),
  );
  assert.deepEqual(sent, []);
});

test('a quarantined device shows on the run that left it, and only that quarantine is cleaned', async (t) => {
  const fx = await sharedFixture(t);
  const registry = fx.open();
  registerRuntimeCapabilityRegistry(registry);
  t.after(() => registerRuntimeCapabilityRegistry(null));
  sources(() => [run('run-a', { status: 'done' })], {
    capabilitySnapshot: () => registry.snapshot(),
  });
  assert.equal((await acquireShared(registry, 'slot-a', 'run-a')).ok, true);
  fx.device.forced.set('uninstall-app', 'fail');
  await registry.release({ slotId: 'slot-a', ownerRunId: 'run-a' });

  const shown = await get('run:run-a');
  assert.equal(shown.record.attention.direct?.reason, 'device-quarantined');
  assert.ok(shown.detail.attention?.kind === 'quarantine');
  assert.equal(shown.detail.attention.device, DEVICE.physicalId);
  const action = actionOf(shown);
  assert.ok(action.kind === 'quarantine');

  await assert.rejects(
    answer({ ...action, epoch: action.epoch + 1 }),
    refused('ATTENTION_CHANGED'),
  );
  // The registry compares again under its own lock, where a newer hand-over could have landed.
  await assert.rejects(
    ports.retryClean(
      { slotId: 'slot-a', physicalId: DEVICE.physicalId },
      { handoffId: action.handoffId, epoch: action.epoch + 1 },
    ),
    /handed over/,
  );
  const dirty = await answer(action);
  assert.equal(dirty.resolved, false);
  assert.ok(dirty.reason);

  fx.device.forced.delete('uninstall-app');
  assert.deepEqual(await answer(actionOf(await get('run:run-a'))), { resolved: true });
  assert.ok(fx.device.empty);
  assert.equal((await get('run:run-a')).record.attention.direct, undefined);
});

test('a run links its slot session, with liveness from structured pane state only', async () => {
  const pane = (dead: boolean | undefined = false): TmuxWorkerSummary => ({
    ref: { nodeId: 'm', session: 'slot-a-tmux', window: '0', pane: '0', target: 'slot-a-tmux:0.0' },
    dead,
    status: { label: 'x', source: 'tmux', confidence: 'high', state: 'active' },
  });
  const elsewhere: TmuxWorkerSummary = {
    ...pane(),
    ref: { nodeId: 'm', session: 'other', window: '0', pane: '0', target: 'other:0.0' },
  };
  const liveness = async (
    workers: TmuxWorkerSummary[],
    status: Run['status'] = 'monitoring',
    holder = 'run-a',
  ) => {
    sources(() => [run('run-a', { slotId: 'slot-a', status })], {
      tmuxWorkers: async () => workers,
      slots: async () => [{ ...SLOT, currentRunId: holder }],
    });
    const { record, detail } = await get('run:run-a');
    assert.equal(record.tmuxLinkCount, detail.tmuxLinks?.length ?? 0);
    return detail.tmuxLinks?.map((link) => [link.tmuxSession, link.source, link.liveness]);
  };
  assert.deepEqual(await liveness([pane()]), [['slot-a-tmux', 'auto', 'live']]);
  assert.deepEqual(await liveness([pane(true)]), [['slot-a-tmux', 'auto', 'dead']]);
  const { dead: _unreported, ...older } = pane();
  assert.deepEqual(await liveness([older]), [['slot-a-tmux', 'auto', 'unknown']]);
  assert.deepEqual(await liveness([elsewhere]), [['slot-a-tmux', 'auto', 'missing']]);
  assert.deepEqual(await liveness([]), [['slot-a-tmux', 'auto', 'unknown']]);
  assert.equal(await liveness([pane()], 'done'), undefined, 'a finished run gave its slot back');
  assert.equal(
    await liveness([pane()], 'human-gating', 'run-b'),
    undefined,
    'a parked run does not show the run that has its slot now',
  );
});

test('a chat links the slots of its own runs, not those of another principal', () => {
  const origin = {
    executionNodeId: 'local',
    sessionId: '22222222-2222-4222-8222-222222222222',
    sessionGeneration: 'gen-1',
    principalId: 'alice',
    verifiedAt: '2026-12-20T10:00:00.000Z',
  };
  const slots = new Map(
    ['run-a', 'run-b'].map((id) => [
      `slot-${id}`,
      { ...SLOT, slot: `slot-${id}`, currentRunId: id },
    ]),
  );
  const started = (id: string, createdByPrincipalId: string) =>
    run(id, { origin, slotId: `slot-${id}`, createdByPrincipalId });
  const links = autoTmuxLinksByChat([started('run-a', 'alice'), started('run-b', 'bob')], slots, {
    callerPrincipalId: 'alice',
    ownedPrincipalIds: new Set(['alice']),
    callerAuthorized: true,
  });
  assert.deepEqual(
    links.get(`local/${origin.sessionId}`)?.map((link) => link.label),
    ['Run slot slot-run-a'],
  );
});
