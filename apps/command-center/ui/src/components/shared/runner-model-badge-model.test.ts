import assert from 'node:assert/strict';
import test from 'node:test';

import { RUNNER_COLORS } from '@farmslot/theme';

import { colors } from '../../styles/theme-tokens.js';

import { runnerModelBadgePresentation } from './runner-model-badge-model.js';

test('runner badge colors come from the shared theme runner palette', () => {
  for (const [runner, color] of Object.entries(RUNNER_COLORS)) {
    assert.equal(runnerModelBadgePresentation({ runner, model: 'm' })?.color, color);
  }
});

test('runner badge trims values, falls back to a neutral color and labels idle agents', () => {
  assert.deepEqual(
    runnerModelBadgePresentation({
      runner: ' mystery ',
      model: ' x-1 ',
      effort: 'high',
      idle: true,
    }),
    {
      color: colors.textSecondary,
      runner: 'mystery',
      model: 'x-1',
      effort: 'high',
      title: 'mystery/x-1 · high (last known, not running)',
    },
  );
  assert.equal(runnerModelBadgePresentation({ runner: '', model: ' ' }), null);
  assert.equal(runnerModelBadgePresentation({ model: 'gpt' })?.runner, 'runner');
});

test('runner badge effort follows the protocol label: blank reads default, off stays off', () => {
  assert.equal(
    runnerModelBadgePresentation({ runner: 'codex', model: 'm', effort: null })?.effort,
    'default',
  );
  assert.equal(
    runnerModelBadgePresentation({ runner: 'codex', model: 'm', effort: ' ' })?.effort,
    'default',
  );
  assert.equal(
    runnerModelBadgePresentation({ runner: 'pi', model: 'm', effort: 'OFF' })?.effort,
    'off',
  );
  assert.equal(runnerModelBadgePresentation({ runner: 'pi', model: 'm' })?.effort, '');
});
