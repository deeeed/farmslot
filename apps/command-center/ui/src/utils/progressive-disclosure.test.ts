import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionCatalogResult } from '@farmslot/protocol';

import {
  eligibleDispatchProfileNodes,
  shouldShowAccountProfilePicker,
  shouldShowWorkerNodePicker,
} from './progressive-disclosure.js';

const multiNodeCatalog: Pick<NativeSessionCatalogResult, 'contexts'> = {
  contexts: [
    {
      cwd: '/work/a',
      label: 'slot-a1',
      slotId: 'slot-a1',
      project: 'alpha',
      executionNodeId: 'worker-b',
      supportsProfiles: true,
    },
    {
      cwd: '/work/a2',
      label: 'slot-a2',
      slotId: 'slot-a2',
      project: 'alpha',
      executionNodeId: 'worker-a',
      supportsProfiles: true,
    },
    {
      cwd: '/work/a3',
      label: 'slot-a3',
      slotId: 'slot-a3',
      project: 'alpha',
      executionNodeId: 'worker-a',
      supportsProfiles: true,
    },
    {
      cwd: '/work/legacy',
      label: 'slot-legacy',
      slotId: 'slot-legacy',
      project: 'alpha',
      executionNodeId: 'worker-legacy',
      supportsProfiles: false,
    },
    {
      cwd: '/work/b1',
      label: 'slot-b1',
      slotId: 'slot-b1',
      project: 'beta',
      supportsProfiles: true,
    },
  ],
};

test('eligibleDispatchProfileNodes deduplicates, sorts, filters unsupported nodes, and scopes by project', () => {
  assert.deepEqual(eligibleDispatchProfileNodes(undefined), []);
  assert.deepEqual(eligibleDispatchProfileNodes({ contexts: [] }), []);
  assert.deepEqual(eligibleDispatchProfileNodes(multiNodeCatalog), [
    'local',
    'worker-a',
    'worker-b',
  ]);
  assert.deepEqual(eligibleDispatchProfileNodes(multiNodeCatalog, 'alpha'), [
    'worker-a',
    'worker-b',
  ]);
  assert.deepEqual(eligibleDispatchProfileNodes(multiNodeCatalog, 'beta'), ['local']);
  assert.deepEqual(eligibleDispatchProfileNodes(multiNodeCatalog, 'unknown'), []);
});

test('shouldShowWorkerNodePicker hides on single-node and slot-locked states unless invalid or errored', () => {
  // Zero or single eligible node: hidden.
  assert.equal(shouldShowWorkerNodePicker({ eligibleNodes: [] }), false);
  assert.equal(shouldShowWorkerNodePicker({ eligibleNodes: ['local'] }), false);
  assert.equal(
    shouldShowWorkerNodePicker({ eligibleNodes: ['local'], slotId: '', chosenNode: '' }),
    false,
  );
  assert.equal(
    shouldShowWorkerNodePicker({ eligibleNodes: ['local'], slotId: '', chosenNode: 'local' }),
    false,
  );

  // Multi-node under automatic slot selection: visible.
  assert.equal(
    shouldShowWorkerNodePicker({ eligibleNodes: ['node-a', 'node-b'], slotId: '' }),
    true,
  );

  // Multi-node locked to an explicit slot: hidden.
  assert.equal(
    shouldShowWorkerNodePicker({ eligibleNodes: ['node-a', 'node-b'], slotId: 'slot-1' }),
    false,
  );

  // Invalid/stale chosen node always reveals picker for recovery.
  assert.equal(
    shouldShowWorkerNodePicker({
      eligibleNodes: ['node-a'],
      slotId: '',
      chosenNode: 'removed-node',
    }),
    true,
  );
  assert.equal(
    shouldShowWorkerNodePicker({
      eligibleNodes: ['node-a', 'node-b'],
      slotId: 'slot-1',
      chosenNode: 'removed-node',
    }),
    true,
  );

  // Active profile error always reveals picker even when single-node or slot-locked.
  assert.equal(
    shouldShowWorkerNodePicker({
      eligibleNodes: ['node-a'],
      slotId: 'slot-1',
      hasProfileError: true,
    }),
    true,
  );
});

test('shouldShowAccountProfilePicker hides by default when empty and reveals for profiles, selection, opt-in, or selected error', () => {
  // Default single-engineer state: 0 profiles, default account, opt-in false.
  assert.equal(
    shouldShowAccountProfilePicker({
      profilesCount: 0,
      selectedProfileId: '',
      showAccountProfilesPref: false,
      hasActiveProfileError: false,
    }),
    false,
  );

  // Background list error while using default account does not reveal the picker.
  assert.equal(
    shouldShowAccountProfilePicker({
      profilesCount: 0,
      selectedProfileId: '',
      showAccountProfilesPref: false,
      hasActiveProfileError: true,
    }),
    false,
  );

  // Auto-reveals once any named profile exists.
  assert.equal(
    shouldShowAccountProfilePicker({
      profilesCount: 1,
      selectedProfileId: '',
      showAccountProfilesPref: false,
      hasActiveProfileError: false,
    }),
    true,
  );

  // Reveals when a profile is already selected (even if list temporarily empty or errored).
  assert.equal(
    shouldShowAccountProfilePicker({
      profilesCount: 0,
      selectedProfileId: 'work',
      showAccountProfilesPref: false,
      hasActiveProfileError: false,
    }),
    true,
  );
  assert.equal(
    shouldShowAccountProfilePicker({
      profilesCount: 0,
      selectedProfileId: 'work',
      showAccountProfilesPref: false,
      hasActiveProfileError: true,
    }),
    true,
  );

  // Reveals when Settings opt-in is enabled.
  assert.equal(
    shouldShowAccountProfilePicker({
      profilesCount: 0,
      selectedProfileId: '',
      showAccountProfilesPref: true,
      hasActiveProfileError: false,
    }),
    true,
  );
});
