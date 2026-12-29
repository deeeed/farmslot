// What viewers of the queue are sent while rows wait, are matched to a slot, start and are put back.
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';

import { WebSocket } from 'ws';

import type { EvalExperimentManifest, QueueItem } from '@farmslot/protocol';

import { COVERAGE_PROJECT, createCoverageFarm } from '../evals/native-coverage.test-support.js';

const farm = createCoverageFarm();
const beta = path.join(farm.root, 'pool/beta.json');
writeFileSync(
  beta,
  JSON.stringify({ ...JSON.parse(readFileSync(beta, 'utf8')), host: 'beta.invalid' }),
);
const { noteNativeHostState, registerNode, unregisterByWs } =
  await import('../fleet/machine-registry.js');
const { GatewayMethodError } = await import('../core/method-error.js');
const { createRun, deleteRun, updateRun } = await import('../runs/store.js');
const { dispatchQueueList, dispatchQueueRemove } = await import('../methods/dispatch/queue.js');
const queue = await import('./dispatch-queue.js');

const socket = new WebSocket('ws://127.0.0.1:9');
socket.on('error', () => {}); // Nothing listens there: the node is registered, and never called.
registerNode('beta', process.pid, socket);
const staleBeta = (nativeHostSkew: boolean) =>
  noteNativeHostState('beta', { nativeHostSkew, nativeHostRuntimeVersion: '0.53.0' });

const AT = '2026-12-29T00:00:00.000Z';
const manifest = path.join(farm.root, 'experiment.json');
const experiment: EvalExperimentManifest = {
  version: 1,
  kind: 'eval-experiment',
  experimentId: 'experiment',
  experimentKey: '1',
  createdAt: AT,
  updatedAt: AT,
  project: COVERAGE_PROJECT,
  familyId: 'experiment',
  case: {
    caseId: 'case',
    source: { kind: 'merged-pr', repo: 'acme/app', prNumber: 1, title: 'fix: totals' },
    taskProfile: 'fix-bug',
    objectiveHash: 'objective',
    referencePackageId: 'package',
    referencePackageHash: 'hash',
    referencePackagePath: '/reference.json',
  },
  rubric: { taskProfile: 'fix-bug', rubricId: 'rubric', rubricVersion: '1', requiredEvidence: [] },
  candidateStrategies: [{ strategyId: 's', label: 'arm', candidateStrategyFingerprint: 'f' }],
  trials: [
    {
      trialId: 'trial-f-retained',
      strategyId: 's',
      caseId: 'case',
      status: 'running',
      missingData: [],
    },
  ],
  missingData: [],
};
writeFileSync(manifest, JSON.stringify(experiment));

const admitAll = async () => new Map();
let sent: QueueItem[][] = [];
type StartRun = Parameters<typeof queue.initDispatchQueue>[1];
const listen = (start: StartRun) =>
  queue.initDispatchQueue((event, payload) => {
    if (event === 'queue.updated') sent.push((payload as { items: QueueItem[] }).items);
  }, start);
beforeEach(async () => {
  await queue.resetDispatchQueueForTests();
  queue.setQueueDispatchPressureCaptureForTests(admitAll);
  staleBeta(false);
  sent = [];
});
after(async () => {
  await queue.resetDispatchQueueForTests();
  unregisterByWs(socket);
  farm.dispose();
});

const SYSTEM = { kind: 'system' } as const;
const add = (ticketOrPr: string, allowedSlots: string[], trial?: Record<string, unknown>) =>
  queue.addItem(
    {
      flowType: 'fix-bug',
      project: COVERAGE_PROJECT,
      ticketOrPr,
      autoDispatch: false,
      allowedSlots,
      ...(trial
        ? {
            queueKind: 'eval-cell' as const,
            evalCell: {
              capGroupId: ticketOrPr,
              experimentId: 'experiment',
              cellId: ticketOrPr,
              experimentManifestPath: manifest,
              trialId: ticketOrPr,
              trialStartParams: trial,
            },
          }
        : {}),
    },
    SYSTEM,
  );
const statuses = (items: QueueItem[]) =>
  items.map(({ ticketOrPr, status }) => [ticketOrPr, status]);

test('cells waiting on a stale native host stay queued, and repeated ticks send nothing', async () => {
  const started: string[] = [];
  listen(async (item) => void started.push(item.ticketOrPr));
  staleBeta(true);
  add('DEFAULT', ['beta-1'], { runner: 'claude' });
  // The free slot is on a current host, but its start checks every host the cell may use.
  add('POOL', ['alpha-1', 'beta-1'], { runner: 'codex', transport: 'native' });
  sent = [];
  await queue.tryDispatchNext();
  await queue.persistQueueNow();
  assert.equal(sent.length, 2, 'each cell says once why it waits');
  const reason = /beta still runs native\/host\.js runtime 0\.53\.0/u;
  for (const item of queue.listItems()) assert.match(item.waitingReason ?? '', reason);

  sent = [];
  for (let tick = 0; tick < 5; tick++) {
    await queue.tryDispatchNext();
    const { items } = dispatchQueueList();
    assert.deepEqual(statuses(items), [
      ['DEFAULT', 'queued'],
      ['POOL', 'queued'],
    ]);
  }
  assert.deepEqual(sent, []);
  assert.deepEqual(started, []);

  // Neither a tmux cell nor a cell bound to the current host waits for it.
  add('TMUX', ['beta-1'], { runner: 'claude', transport: 'tmux' });
  add('ALPHA', ['alpha-1'], { runner: 'claude' });
  await queue.tryDispatchNext();
  await queue.tryDispatchNext();
  assert.deepEqual(started, ['TMUX', 'ALPHA']);
  staleBeta(false);
  await queue.tryDispatchNext();
  await queue.tryDispatchNext();
  assert.deepEqual(started.slice(2), ['DEFAULT', 'POOL'], 'the refreshed host takes both');
});

test('a trial that is already recorded needs no current host; an unreadable record says so once', async () => {
  const started: string[] = [];
  listen(async (item) => void started.push(item.ticketOrPr));
  staleBeta(true);
  add('RETAINED', ['beta-1'], { runner: 'claude' });
  add('FRESH', ['beta-1'], { runner: 'claude' });
  await queue.tryDispatchNext();
  await queue.tryDispatchNext();
  assert.deepEqual(started, ['RETAINED']);

  rmSync(manifest);
  try {
    await queue.tryDispatchNext();
    sent = [];
    await queue.tryDispatchNext();
    const [fresh] = queue.listItems();
    assert.equal(fresh?.status, 'queued');
    assert.match(fresh.waitingReason ?? '', /ENOENT/u);
    assert.deepEqual(sent, []);
  } finally {
    writeFileSync(manifest, JSON.stringify(experiment));
  }
});

test('a selection error puts the row back before viewers are sent its reason', async () => {
  listen(async () => assert.fail('nothing was selected'));
  const { id } = add('SELECTION', ['alpha-1']);
  sent = [];
  let duringProbe: QueueItem[] = [];
  queue.setQueueDispatchPressureCaptureForTests(async () => {
    duringProbe = queue.listItems();
    throw new Error('pressure is unreadable');
  });
  await queue.tryDispatchNext();
  await queue.tryDispatchNext();
  assert.deepEqual(statuses(duringProbe), [['SELECTION', 'queued']]);
  assert.equal(sent.length, 1);
  assert.deepEqual(statuses(sent[0]!), [['SELECTION', 'queued']]);
  assert.equal(sent[0]![0]!.waitingReason, 'pressure is unreadable');
  assert.equal(queue.isQueueItemStarting(id), false);
});

test('a starting row stays listed until it is put back or its run exists', async (t) => {
  let entered = () => {};
  let settle: (error?: Error) => void = () => {};
  listen(async () => {
    const settled = new Promise<void>((resolve, reject) => {
      settle = (error) => (error ? reject(error) : resolve());
    });
    entered();
    await settled;
  });
  const first = add('FIRST', ['alpha-1']);
  const second = add('SECOND', ['no-such-slot']);
  sent = [];
  const begin = () => {
    const starting = new Promise<void>((resolve) => (entered = resolve));
    const pass = queue.tryDispatchNext();
    return { starting, pass };
  };

  const refused = begin();
  await refused.starting;
  const { items } = dispatchQueueList();
  assert.deepEqual(statuses(items), [
    ['FIRST', 'dispatching'],
    ['SECOND', 'queued'],
  ]);
  assert.throws(() => dispatchQueueRemove({ itemId: first.id }), { code: 'INVALID_STATE' });
  const reordered = queue.reorderItems([second.id, first.id], SYSTEM);
  assert.deepEqual(statuses(reordered), [
    ['SECOND', 'queued'],
    ['FIRST', 'dispatching'],
  ]);
  settle(new GatewayMethodError('BUSY', 'try again later'));
  await refused.pass;
  assert.equal(sent.at(-1)!.find(({ id }) => id === first.id)?.waitingReason, 'try again later');
  assert.ok(
    sent.every((rows) => rows.length === 2),
    'no message drops a row',
  );

  const created = begin();
  await created.starting;
  const run = createRun({
    flowType: 'fix-bug',
    project: COVERAGE_PROJECT,
    ticketOrPr: 'FIRST',
  });
  t.after(async () => {
    updateRun(run.id, { status: 'cancelled' });
    await deleteRun(run.id);
  });
  queue.stampQueueItemRunId(first.id, run.id);
  assert.deepEqual(statuses(queue.listItems()), [['SECOND', 'queued']], 'the run replaces it');
  settle();
  await created.pass;
  assert.deepEqual(statuses(queue.listItems()), [['SECOND', 'queued']]);
});
