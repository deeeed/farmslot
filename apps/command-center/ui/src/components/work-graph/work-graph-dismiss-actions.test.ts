import assert from 'node:assert/strict';
import { test } from 'node:test';

import { workGraphClearSummary, workGraphDismissNotice } from './work-graph-dismiss-actions.js';

test('dismiss notice names the plan and any cancelled queued dispatches', () => {
  assert.equal(
    workGraphDismissNotice('Lead plan', { status: 'archived', cancelledQueueItems: 0 }),
    'Dismissed "Lead plan".',
  );
  assert.equal(
    workGraphDismissNotice('Lead plan', { status: 'deleted', cancelledQueueItems: 2 }),
    'Deleted "Lead plan"; cancelled 2 queued dispatch(es).',
  );
});

test('clear summary reports skipped refusals without retrying them', () => {
  assert.equal(workGraphClearSummary(3, []), 'Cleared 3 plan(s).');
  assert.equal(
    workGraphClearSummary(1, ['B: Archive refused: 1 run(s)']),
    'Cleared 1 plan(s). Skipped 1: B: Archive refused: 1 run(s)',
  );
});
