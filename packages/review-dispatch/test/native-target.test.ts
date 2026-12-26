import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeRunnerOption } from '@farmslot/protocol';

import {
  nativeContinuePicker,
  nativeModelChange,
  nativeModelPicker,
  nativeRolloverTarget,
} from '../src/native-target.js';

const claude: NativeRunnerOption = {
  runner: 'claude',
  models: ['opus', 'sonnet'],
  defaultModel: 'opus',
  efforts: ['low', 'high'],
  modes: ['default', 'plan'],
};
const codex: NativeRunnerOption = {
  runner: 'codex',
  models: ['gpt-a', 'gpt-b'],
  defaultModel: 'gpt-a',
  efforts: ['medium'],
  modes: ['default'],
};
const runners = [claude, codex];
const catalog = { runners, sessionTargets: true } as const;
const session = { runner: 'claude', model: 'sonnet', effort: 'high', executionNodeId: 'local' };

test('the model picker starts on the current setting and sends only what changed', () => {
  const picker = nativeModelPicker(catalog, session);
  assert.ok(picker?.selection);
  assert.deepEqual(
    picker.catalog.runners.map(({ id }) => id),
    ['claude'],
  );
  const initial = picker.selection;
  assert.deepEqual([initial.model, initial.effort], ['sonnet', 'high']);
  assert.equal(nativeModelChange(initial, picker.selection), undefined);
  picker.setModel(picker.rows[0]!.id, null);
  assert.deepEqual(nativeModelChange(initial, picker.selection), { model: null });
  assert.equal(nativeModelPicker({ ...catalog, runners: [codex] }, session), undefined);
});

test('continuing elsewhere starts on another runner with its own defaults', () => {
  const picker = nativeContinuePicker(catalog, session);
  assert.ok(picker?.selection);
  assert.equal(picker.selection.runner, 'codex');
  assert.equal(picker.selection.effort, null);
  assert.deepEqual(nativeRolloverTarget(runners, picker.selection), {
    runner: 'codex',
    modes: ['default'],
  });
  assert.deepEqual(
    nativeRolloverTarget(
      runners,
      { runner: 'codex', model: 'gpt-b', effort: 'medium' },
      { profileId: 'job', accountContextId: 'ctx' },
    ),
    {
      runner: 'codex',
      model: 'gpt-b',
      effort: 'medium',
      profile: { profileId: 'job', accountContextId: 'ctx' },
      modes: ['default'],
    },
  );
  assert.equal(nativeContinuePicker({ ...catalog, runners: [claude] }, session), undefined);
  // An older gateway would start it without the account check.
  assert.equal(nativeContinuePicker({ runners }, session), undefined);
  assert.equal(nativeModelPicker({ runners }, session), undefined);
});
