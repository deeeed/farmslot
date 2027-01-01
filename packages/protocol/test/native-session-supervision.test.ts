import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  isStandaloneNativeSessionWaiting,
  nativeSessionHasPendingRequest,
  nativeSessionWorkbenchExecutionState,
  sessionNeedsAttention,
} from '../src/index.js';

const AT = '2026-12-18T10:00:00.000Z';

test('nativeSessionHasPendingRequest ignores transient waiting without unanswered requests', () => {
  assert.equal(nativeSessionHasPendingRequest(undefined), false);
  assert.equal(nativeSessionHasPendingRequest({ state: 'waiting' }), false);
  assert.equal(
    nativeSessionHasPendingRequest({ state: 'waiting' }, []),
    false,
    'empty pendingRequests never signals an operator wait',
  );
  assert.equal(
    nativeSessionHasPendingRequest({ state: 'waiting', pendingRequestSince: AT }, []),
    false,
    'an explicit empty live request list overrides a stale list timestamp',
  );
  assert.equal(
    nativeSessionHasPendingRequest({ state: 'waiting' }, [], { pendingRequests: 1 }),
    true,
    'metadataOmitted.pendingRequests > 0 preserves attention even when pendingRequests array is empty',
  );
  assert.equal(
    nativeSessionHasPendingRequest({ state: 'waiting' }, [
      { request: { id: 'req-1' }, responseState: 'unknown' },
    ]),
    false,
    'an already-answered request does not wait on the operator',
  );
  assert.equal(
    nativeSessionHasPendingRequest({ state: 'waiting' }, [{ request: { id: 'req-1' } }]),
    true,
  );
  assert.equal(nativeSessionHasPendingRequest({ state: 'waiting', pendingRequestSince: AT }), true);
  assert.equal(nativeSessionHasPendingRequest({ state: 'closed', pendingRequestSince: AT }), false);
});

test('nativeSessionWorkbenchExecutionState maps transient waiting and queued idle to active', () => {
  assert.equal(nativeSessionWorkbenchExecutionState({ state: 'running' }), 'active');
  assert.equal(nativeSessionWorkbenchExecutionState({ state: 'starting' }), 'starting');
  assert.equal(nativeSessionWorkbenchExecutionState({ state: 'waiting' }), 'active');
  assert.equal(
    nativeSessionWorkbenchExecutionState({ state: 'waiting', pendingRequestSince: AT }),
    'idle',
  );
  assert.equal(nativeSessionWorkbenchExecutionState({ state: 'idle', queuedCount: 1 }), 'active');
  assert.equal(nativeSessionWorkbenchExecutionState({ state: 'idle', queuedCount: 0 }), 'idle');
  assert.equal(nativeSessionWorkbenchExecutionState({ state: 'closing' }), 'closed');
  assert.equal(nativeSessionWorkbenchExecutionState({ state: 'failed' }), 'failed');
  assert.equal(nativeSessionWorkbenchExecutionState(undefined, 'active'), 'active');
});

test('isStandaloneNativeSessionWaiting and sessionNeedsAttention ignore queued-only sessions', () => {
  assert.equal(
    isStandaloneNativeSessionWaiting({
      id: 's1',
      executionNodeId: 'local',
      state: 'waiting',
    }),
    false,
  );
  assert.equal(
    isStandaloneNativeSessionWaiting({
      id: 's1',
      executionNodeId: 'local',
      state: 'waiting',
      pendingRequestSince: AT,
    }),
    true,
  );
  assert.equal(
    sessionNeedsAttention({
      id: 's1',
      executionNodeId: 'local',
      state: 'waiting',
      queuedCount: 2,
    }),
    false,
  );
  assert.equal(
    sessionNeedsAttention({
      id: 's1',
      executionNodeId: 'local',
      state: 'waiting',
      pendingRequestSince: AT,
    }),
    true,
  );
});
