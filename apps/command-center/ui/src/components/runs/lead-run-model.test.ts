import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import type { LeadDrivenRunState, RunStatus } from '@farmslot/protocol';

import { leadRunView } from './lead-run-model.js';

const NOW = Date.parse('2026-05-14T05:00:00.000Z');

function view(status: RunStatus, state: Partial<LeadDrivenRunState> = {}) {
  return leadRunView(
    {
      status,
      engineState: {
        interactiveDev: {
          leadDriven: true,
          waitingOn: 'lead',
          waitingSince: '2026-05-14T04:59:00.000Z',
          leadWaitMs: 30_000,
          turnCount: 2,
          steerCount: 1,
          ...state,
        },
      },
    },
    NOW,
  );
}

test('an open wait counts on top of the finished ones', () => {
  const waiting = view('monitoring');
  assert.equal(waiting?.headline, 'Waiting on the lead for 1m 0s');
  assert.equal(waiting?.leadWaitMs, 90_000);
  const working = view('monitoring', { waitingOn: 'worker' });
  assert.equal(working?.headline, 'The worker has the turn for 1m 0s');
  assert.equal(working?.leadWaitMs, 30_000);
});

test('a discarded branch names the commit that brings it back', () => {
  const closed = view('done', {
    close: {
      outcome: 'no-pr',
      unsavedWork: 'discard',
      branch: 'feat/x',
      headSha: 'abc123',
      discardedSha: 'abc123',
      branchKept: false,
      closedAt: '2026-05-14T04:59:30.000Z',
    },
  });
  assert.equal(closed?.headline, 'Closed without a pull request');
  assert.equal(closed?.onLead, false);
  assert.equal(closed?.leadWaitMs, 60_000, 'the last wait counts up to the close');
  assert.deepEqual(closed?.closeFacts, [
    'Branch feat/x was discarded. Its last commit was abc123.',
  ]);
});

test('a cancelled run ends its wait, and an autonomous run has no lead view', () => {
  assert.equal(view('cancelled')?.headline, 'Run cancelled');
  assert.equal(view('cancelled')?.leadWaitMs, 30_000);
  assert.equal(leadRunView({ status: 'monitoring', engineState: {} }, NOW), null);
});
