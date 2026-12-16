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
      title: 'runner=mystery model=x-1 effort=high (last known, not running)',
    },
  );
  assert.equal(runnerModelBadgePresentation({ runner: '', model: ' ' }), null);
  assert.equal(runnerModelBadgePresentation({ model: 'gpt' })?.runner, 'runner');
});
