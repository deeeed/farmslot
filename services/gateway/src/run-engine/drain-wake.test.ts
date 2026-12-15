// A drain-held step leaves as soon as its run is cancelled, paused or superseded, through the
// real run store: no drain change has to happen first.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';

import { PipelineSteps as S, type Run } from '@farmslot/protocol';

import {
  admitDisruptiveStep,
  beginGatewayDrain,
  beginMachineDrain,
  cancelGatewayDrain,
  cancelMachineDrain,
  gatewayDrainStatus,
  sleepUntilDrainEnds,
} from '../core/gateway-drain.js';
import { createRun, getRun, updateRun } from '../runs/store.js';

import { withStepDrainAdmission } from './drain-admission.js';
import { deleteTestRunIfPresent } from './test-fixtures.js';

const changes: Array<[string, (run: Run) => Partial<Run>]> = [
  ['cancel', () => ({ status: 'cancelled' })],
  ['pause', () => ({ status: 'paused' })],
  [
    'generation bump',
    (run) => ({
      engineState: { ...run.engineState, generation: (run.engineState?.generation ?? 0) + 1 },
    }),
  ],
];

function fixtureRun(t: { after(fn: () => void): void }): Run {
  const run = createRun({
    project: 'drain-wake-fixture',
    flowType: 'fix-bug',
    mode: 'interactive',
    ticketOrPr: 'DRAIN-WAKE',
  });
  t.after(() => deleteTestRunIfPresent(run.id));
  return run;
}

for (const [name, change] of changes)
  test(`a drain-held step exits at once on ${name}`, { timeout: 2000 }, async (t) => {
    const run = fixtureRun(t);
    t.after(() => cancelGatewayDrain());
    beginGatewayDrain({ reason: 'wake canary', ttlSec: 600 });
    const generation = run.engineState?.generation ?? 0;
    let ran = false;
    const held = withStepDrainAdmission(
      run.id,
      S.PREPARE,
      generation,
      () => {},
      'abandoned',
      async () => {
        ran = true;
        return 'ran';
      },
    );
    const prepare = () => getRun(run.id)?.steps.find((step) => step.name === S.PREPARE);
    while (!/Held until drain ends/.test(prepare()?.detail ?? '')) await nextTurn();

    updateRun(run.id, change(getRun(run.id)!));
    assert.equal(await held, 'abandoned');
    assert.equal(ran, false);
    assert.equal(gatewayDrainStatus().draining, true, 'the drain itself never ended');
    assert.deepEqual(gatewayDrainStatus().blocking, []);
  });

/** Settles within a few event-loop turns, or reports that it is still pending. */
async function settlesSoon(work: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void work.then(() => (settled = true));
  for (let turn = 0; turn < 5 && !settled; turn++) await nextTurn();
  return settled;
}

test(
  "another run's writes never wake a run's placement sleep or drain-held step",
  { timeout: 2000 },
  async (t) => {
    const [mine, other] = [fixtureRun(t), fixtureRun(t)];
    const placement = () => sleepUntilDrainEnds(mine.id, 60_000, delay);
    const writeOther = () => {
      updateRun(other.id, { status: 'monitoring' });
      updateRun(other.id, { engineState: { ...other.engineState, generation: 7 } });
    };

    // No drain at all, then an unrelated machine's drain: a plain host-load wait keeps sleeping.
    for (const drain of [false, true]) {
      if (drain) beginMachineDrain('machine-b', { reason: 'other node' }, undefined);
      const sleeping = placement();
      writeOther();
      assert.equal(await settlesSoon(sleeping), false, `woken by another run (drain=${drain})`);
      updateRun(mine.id, { status: 'monitoring' });
      assert.equal(await settlesSoon(sleeping), true, 'its own run change wakes it');
    }

    // A step held by its own node's drain rechecks only for its run or that drain.
    beginMachineDrain('machine-a', { reason: 'deploy' }, undefined);
    let rechecks = 0;
    const admitted = admitDisruptiveStep({
      runId: mine.id,
      step: 'prepare',
      machine: 'machine-a',
      stillWanted: () => ++rechecks > 0,
    });
    writeOther();
    await settlesSoon(admitted);
    assert.equal(rechecks, 0, 'another run never wakes it');
    updateRun(mine.id, { status: 'ci-watching' });
    await until(() => rechecks === 1);
    cancelMachineDrain('machine-b');
    assert.equal(await settlesSoon(admitted), false, "another node's drain ending never admits it");
    assert.equal(rechecks, 1);
    cancelMachineDrain('machine-a');
    const release = await admitted;
    assert.ok(release, 'its own node drain ending admits it');
    release();
  },
);

async function until(check: () => boolean): Promise<void> {
  while (!check()) await nextTurn();
}
