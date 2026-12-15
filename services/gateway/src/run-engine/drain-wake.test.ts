// A drain-held step leaves as soon as its run is cancelled, paused or superseded, through the
// real run store: no drain change has to happen first.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { PipelineSteps as S, type Run } from '@farmslot/protocol';

import {
  beginGatewayDrain,
  cancelGatewayDrain,
  gatewayDrainStatus,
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

for (const [name, change] of changes)
  test(`a drain-held step exits at once on ${name}`, { timeout: 2000 }, async (t) => {
    const run = createRun({
      project: 'drain-wake-fixture',
      flowType: 'fix-bug',
      mode: 'interactive',
      ticketOrPr: 'DRAIN-WAKE',
    });
    t.after(() => deleteTestRunIfPresent(run.id));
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
