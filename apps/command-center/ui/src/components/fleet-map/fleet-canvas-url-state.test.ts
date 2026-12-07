import assert from 'node:assert/strict';
import test from 'node:test';

import { fleetCanvasUrlStateFromHash, fleetCanvasUrlStateHash } from './fleet-canvas-url-state.js';

test('fleet canvas URL state parses route params and truthy refresh values', () => {
  assert.deepEqual(
    fleetCanvasUrlStateFromHash('#fleet?group=resource&view=list&refresh=yes&status=manual'),
    {
      groupBy: 'resource',
      viewMode: 'list',
      fleetRefreshOpen: true,
      statusFilter: 'manual',
    },
  );
  assert.deepEqual(fleetCanvasUrlStateFromHash('#fleet?group=project&view=card&refresh=0'), {
    groupBy: 'project',
    viewMode: 'card',
    fleetRefreshOpen: false,
    statusFilter: 'all',
  });
});

test('fleet defaults are URL-owned and omit stored preferences', () => {
  assert.deepEqual(fleetCanvasUrlStateFromHash('#fleet?group=unknown&view=wide&status=bogus'), {
    groupBy: 'machine',
    viewMode: 'list',
    fleetRefreshOpen: false,
    statusFilter: 'all',
  });
  assert.equal(fleetCanvasUrlStateFromHash('#fleet').viewMode, 'list');
  assert.equal(fleetCanvasUrlStateFromHash('#fleet?view=card').viewMode, 'card');
  assert.equal(fleetCanvasUrlStateFromHash('#fleet?status=manual').statusFilter, 'manual');
  assert.equal(fleetCanvasUrlStateFromHash('#fleet').statusFilter, 'all');
});

test('fleet canvas hash updates preserve unrelated params', () => {
  assert.equal(
    fleetCanvasUrlStateHash(
      { groupBy: 'machine', viewMode: 'list', fleetRefreshOpen: true, statusFilter: 'all' },
      '#fleet?projects=web&machines=m1&group=project',
    ),
    '#fleet?projects=web&machines=m1&refresh=1',
  );
  assert.equal(
    fleetCanvasUrlStateHash(
      { groupBy: 'project', viewMode: 'card', fleetRefreshOpen: false, statusFilter: 'manual' },
      '#fleet?projects=web&refresh=1',
    ),
    '#fleet?projects=web&group=project&view=card&status=manual',
  );
  assert.equal(
    fleetCanvasUrlStateHash(
      { groupBy: 'machine', viewMode: 'card', fleetRefreshOpen: false, statusFilter: 'all' },
      '#prs?group=project',
    ),
    null,
  );
});
