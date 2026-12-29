// A paused eval group: durable, shown in the queue list, and never dispatched until resumed.
import assert from 'node:assert/strict';
import test, { after, beforeEach } from 'node:test';

import type { FleetStatus } from '@farmslot/protocol';

import {
  addItem,
  assertQueueClaimHeld,
  claimQueueItem,
  getQueueSnapshot,
  initDispatchQueue,
  releaseQueueClaim,
  resetDispatchQueueForTests,
  setQueueDispatchPressureCaptureForTests,
  tryDispatchNext,
} from '../backlog/dispatch-queue.js';
import { setCachedFleetForTests } from '../fleet/state.js';
import { dispatchQueueList } from '../methods/dispatch/queue.js';
import { evalSuiteCapGet, evalSuiteCapUpdate } from '../methods/eval.js';
import { createRun, deleteRun, updateRun } from '../runs/store.js';

import { loadEvalSuiteCaps, setEvalSuiteCap } from './suite-cap-store.js';

const PROJECT = 'farmslot-farm';
const SLOT = 'cap-pause-slot';

const readyFleetSlot = (slotId: string): FleetStatus => ({
  checkedAt: '2026-07-02T00:00:00.000Z',
  slots: [
    {
      slot: slotId,
      machine: 'demo',
      platform: 'cli',
      project: 'farmslot-farm',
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
      runner: null,
      model: null,
      deviceName: null,
      taskPhase: null,
      taskStepProgress: null,
    },
  ],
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

beforeEach(async () => {
  await resetDispatchQueueForTests();
  setQueueDispatchPressureCaptureForTests(
    async (machines) =>
      new Map(
        machines.map((machine) => [
          machine,
          {
            outcome: 'admitted' as const,
            machine,
            state: 'green' as const,
            evidence: {
              machine,
              generation: `${machine}|test`,
              evaluatedAt: '2026-04-15T00:00:00.000Z',
              samples: [],
              consecutiveCriticalSamples: 0,
              requiredConsecutiveCriticalSamples: 3,
              staleAfterMs: 150_000,
              latestSampleAt: '2026-04-15T00:00:00.000Z',
            },
          },
        ]),
      ),
  );
});
after(() => {
  setQueueDispatchPressureCaptureForTests();
  setCachedFleetForTests(null);
});

function enqueueCell(capGroupId: string, trialId: string) {
  return addItem(
    {
      queueKind: 'eval-cell',
      flowType: 'fix-bug',
      project: PROJECT,
      ticketOrPr: trialId,
      autoDispatch: false,
      allowedSlots: [SLOT],
      evalCell: {
        capGroupId,
        suiteId: 'dataset',
        cellId: trialId,
        experimentId: 'experiment',
        experimentManifestPath: '/tmp/eval/manifest.json',
        trialId,
        trialStartParams: {
          project: PROJECT,
          experimentManifestPath: '/tmp/eval/manifest.json',
          axes: {},
        },
      },
    },
    { kind: 'system' },
  );
}

function trialRun(capGroupId: string, trialId: string) {
  return createRun({
    flowType: 'fix-bug',
    project: PROJECT,
    ticketOrPr: trialId,
    engineState: {
      evalExperiment: {
        capGroupId,
        experimentId: 'experiment',
        experimentKey: 'experiment-key',
        experimentManifestPath: '/tmp/eval/manifest.json',
        packagePath: '/tmp/eval/package.json',
        candidateStrategyFingerprint: 'fingerprint',
        trialId,
      },
    },
  });
}

test('a paused group keeps its cells listed and queued, through a restart, until resumed', async () => {
  setCachedFleetForTests(readyFleetSlot(SLOT));
  const started: string[] = [];
  initDispatchQueue(
    () => {},
    async (item) => {
      started.push(item.id);
    },
  );
  const cell = enqueueCell('pause-group', 'cell-1');
  await evalSuiteCapUpdate({ capGroupId: 'pause-group', paused: true });
  await tryDispatchNext();
  assert.deepEqual(started, []);
  const listed = dispatchQueueList();
  assert.match(listed.items.find((item) => item.id === cell.id)?.waitingReason ?? '', /paused/);
  assert.deepEqual(
    listed.evalCapGroups?.map(({ capGroupId, paused, queued }) => [capGroupId, paused, queued]),
    [['pause-group', true, 1]],
  );

  await loadEvalSuiteCaps();
  assert.equal(evalSuiteCapGet({ capGroupId: 'pause-group' }).paused, true, 'read from disk');
  await setEvalSuiteCap('pause-group', 3);
  assert.equal(evalSuiteCapGet({ capGroupId: 'pause-group' }).paused, true, 'a new cap keeps it');
  await tryDispatchNext();
  assert.deepEqual(started, []);

  const resumed = await evalSuiteCapUpdate({ capGroupId: 'pause-group', paused: false });
  assert.deepEqual([resumed.paused, resumed.cap], [false, 3], 'a resume keeps the cap');
  await tryDispatchNext();
  await tryDispatchNext();
  assert.deepEqual(started, [cell.id]);
});

test('a pause stops a cell that was claimed but has no run yet', async () => {
  const cell = enqueueCell('late-pause', 'cell-late');
  const claim = claimQueueItem(cell.id, 'test');
  assert.ok(claim);
  assertQueueClaimHeld(claim);
  await evalSuiteCapUpdate({ capGroupId: 'late-pause', paused: true });
  assert.throws(() => assertQueueClaimHeld(claim), /paused/);
  releaseQueueClaim(claim);
  await evalSuiteCapUpdate({ capGroupId: 'late-pause', paused: false });
  assert.equal(
    dispatchQueueList().items.find((item) => item.id === cell.id)?.waitingReason,
    undefined,
  );
});

test('a trial started outside the queue holds its place in the cap', async (t) => {
  setCachedFleetForTests(readyFleetSlot(SLOT));
  const started: string[] = [];
  let broadcasts = 0;
  initDispatchQueue(
    (event) => {
      if (event === 'queue.updated') broadcasts += 1;
    },
    async (item) => {
      started.push(item.id);
    },
  );
  const cell = enqueueCell('outside-group', 'cell-2');
  dispatchQueueList();
  const run = trialRun(' outside-group ', 'direct-trial');
  t.after(async () => {
    updateRun(run.id, { status: 'cancelled' });
    await deleteRun(run.id);
  });
  updateRun(run.id, { status: 'monitoring' });
  const before = broadcasts;
  await tryDispatchNext();
  assert.deepEqual(started, [], 'the direct trial fills the cap of one');
  assert.equal(broadcasts, before + 1, 'clients are told the running count moved');
  assert.equal(dispatchQueueList().evalCapGroups?.[0].active, 1);
  assert.equal(getQueueSnapshot().find((item) => item.id === cell.id)?.status, 'queued');

  updateRun(run.id, { status: 'done' });
  await tryDispatchNext();
  assert.deepEqual(started, [cell.id]);
});

test('an update needs a cap or a pause, and the pause must be a boolean', async () => {
  await assert.rejects(evalSuiteCapUpdate({ capGroupId: 'g' }), /cap or paused is required/);
  await assert.rejects(
    // @ts-expect-error a client can send anything
    evalSuiteCapUpdate({ capGroupId: 'g', paused: 'yes' }),
    /true or false/,
  );
});
