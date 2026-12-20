import assert from 'node:assert/strict';
import { test } from 'node:test';

import { litBindings } from '../../testing/lit-text.js';

import { FleetSummaryBar } from './summary-bar.js';

test('each pill names its full counts, since phone widths show only glyphs and numbers', () => {
  const bar = new FleetSummaryBar();
  const labels = () => litBindings(bar.render(), 'aria-label=');
  assert.deepEqual(labels(), ['Sessions: 0 running', 'Runs: 0 active', 'Needs you: 0']);
  bar.activity = {
    sessionsRunning: 2,
    sessionsWaiting: 1,
    runsActive: 4,
    runsGated: 3,
    needsYou: 5,
  };
  assert.deepEqual(labels(), [
    'Sessions: 2 running, 1 waiting',
    'Runs: 4 active, 3 blocked or gated',
    'Needs you: 5',
  ]);
});
