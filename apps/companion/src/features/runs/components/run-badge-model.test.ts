import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { RunListRow } from '@farmslot/protocol';

import { engineBadgeView, modelDisplayName, queueSlotChip, runCardEngine } from './run-badge-model';

test('a model shows its own name without the provider path', () => {
  assert.equal(
    modelDisplayName('accounts/fireworks/models/deepseek-v4p1-flash-1214'),
    'deepseek-v4p1-flash-1214',
  );
  assert.equal(modelDisplayName('NemoChonk-Flash-422B'), 'NemoChonk-Flash-422B');
  assert.equal(modelDisplayName(' '), '');
  assert.equal(modelDisplayName(undefined), '');
});

test('the engine badge names runner and model, and an effort only when it is not the default', () => {
  assert.deepEqual(engineBadgeView({ runner: 'pi', model: 'local/m1', effort: 'high' }), {
    runner: 'pi',
    text: 'pi · m1',
    effort: 'high',
    label: 'pi local/m1 high',
  });
  assert.equal(engineBadgeView({ runner: 'pi', model: 'm1', effort: '' })?.effort, '');
  assert.deepEqual(engineBadgeView({ runner: 'codex' }), {
    runner: 'codex',
    text: 'codex',
    effort: '',
    label: 'codex',
  });
  assert.equal(engineBadgeView({ runner: null, model: null, effort: 'high' }), null);
});

test('a run without metrics yet shows the runner and model its slot step chose', () => {
  const run = (metrics: object, outputs: object) =>
    ({ metrics, steps: [{ name: 'find-slot', outputs }] }) as Pick<RunListRow, 'metrics' | 'steps'>;
  assert.deepEqual(runCardEngine(run({}, { runner: 'pi', model: 'm1' })), {
    runner: 'pi',
    model: 'm1',
  });
  assert.deepEqual(runCardEngine(run({ runner: 'pi', model: 'm2' }, { model: 'm1' })), {
    runner: 'pi',
    model: 'm2',
  });
  assert.deepEqual(runCardEngine(run({}, { model: 7 })), { runner: null, model: null });
});

test('the slot chip names the preferred slot, then the allowed ones', () => {
  assert.equal(queueSlotChip({ slotId: 'a-1', allowedSlots: ['a-1', 'a-2'] }).text, 'a-1');
  assert.equal(queueSlotChip({ allowedSlots: ['a-2'] }).text, 'a-2');
  assert.deepEqual(queueSlotChip({ allowedSlots: ['a-1', 'a-2'] }), {
    text: '2 slots',
    label: 'Allowed slots a-1, a-2',
  });
  assert.equal(queueSlotChip({ allowedSlots: null }).text, 'Any slot');
});
