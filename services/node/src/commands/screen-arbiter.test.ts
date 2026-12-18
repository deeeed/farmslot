import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  arbitrateTier,
  HostFocusLedger,
  type ScreenConsumer,
  tierForLegacyRequest,
} from './screen-arbiter.js';

const stream = (id: string, requestedTier: 'grid' | 'focus'): ScreenConsumer => ({
  id,
  kind: 'stream',
  requestedTier,
});

test('effective tier is the highest requested tier among consumers', () => {
  const base = { currentTier: 'grid' as const, otherFocusTargets: 0 };
  assert.equal(arbitrateTier({ ...base, consumers: [stream('a', 'grid')] }), 'grid');
  assert.equal(
    arbitrateTier({ ...base, consumers: [stream('a', 'grid'), stream('b', 'focus')] }),
    'focus',
  );
  assert.equal(arbitrateTier({ ...base, consumers: [] }), 'grid');
});

test('host cap downgrades a new focus target but keeps one that already runs focus', () => {
  const consumers = [stream('a', 'focus')];
  assert.equal(arbitrateTier({ consumers, currentTier: 'grid', otherFocusTargets: 2 }), 'grid');
  assert.equal(arbitrateTier({ consumers, currentTier: null, otherFocusTargets: 2 }), 'grid');
  assert.equal(arbitrateTier({ consumers, currentTier: 'focus', otherFocusTargets: 2 }), 'focus');
  assert.equal(arbitrateTier({ consumers, currentTier: 'grid', otherFocusTargets: 1 }), 'focus');
  assert.equal(
    arbitrateTier({ consumers, currentTier: 'grid', otherFocusTargets: 1, hostFocusCap: 1 }),
    'grid',
  );
});

test('a record consumer pins the running tier in both directions', () => {
  const record: ScreenConsumer = { id: 'r', kind: 'record', requestedTier: 'grid' };
  assert.equal(
    arbitrateTier({
      consumers: [record, stream('a', 'focus')],
      currentTier: 'grid',
      otherFocusTargets: 0,
    }),
    'grid',
  );
  assert.equal(
    arbitrateTier({ consumers: [record], currentTier: 'focus', otherFocusTargets: 0 }),
    'focus',
  );
  // Before the source exists the recording's own request decides.
  assert.equal(
    arbitrateTier({
      consumers: [{ ...record, requestedTier: 'focus' }],
      currentTier: null,
      otherFocusTargets: 0,
    }),
    'focus',
  );
});

test('a v1 source never runs focus', () => {
  assert.equal(
    arbitrateTier({
      consumers: [stream('a', 'focus')],
      currentTier: null,
      otherFocusTargets: 0,
      maxSupportedTier: 'grid',
    }),
    'grid',
  );
});

test('legacy requests map maxFps above the grid rate to focus', () => {
  assert.equal(tierForLegacyRequest(undefined), 'grid');
  assert.equal(tierForLegacyRequest(15), 'grid');
  assert.equal(tierForLegacyRequest(30), 'focus');
});

test('focus ledger counts other focus targets only', () => {
  const ledger = new HostFocusLedger();
  ledger.set('a', 'focus');
  ledger.set('b', 'focus');
  ledger.set('c', 'grid');
  assert.equal(ledger.othersAt('a'), 1);
  assert.equal(ledger.othersAt('c'), 2);
  ledger.set('a', null);
  assert.equal(ledger.othersAt('c'), 1);
});
