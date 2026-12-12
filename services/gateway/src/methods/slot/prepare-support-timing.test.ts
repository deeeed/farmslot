import assert from 'node:assert/strict';
import test from 'node:test';

import { timedDeliveryProgress } from './prepare-support-timing.js';

test('each delivery phase is timed until the next starts, the last until the summary', () => {
  let clock = 0;
  const { progress, summary } = timedDeliveryProgress(() => clock);
  progress.phase = 'reading the bundle';
  clock += 250;
  progress.phase = 'uploading';
  progress.sentBytes = 10;
  clock += 1_500;
  progress.phase = 'activating';
  clock += 40;
  assert.equal(progress.phase, 'activating');
  assert.equal(summary(), 'reading the bundle 0.3s, uploading 1.5s, activating 0.0s');
  assert.equal(progress.sentBytes, 10);
});
