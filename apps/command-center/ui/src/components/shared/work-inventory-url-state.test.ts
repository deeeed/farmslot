import assert from 'node:assert/strict';
import { test } from 'node:test';

import { applyWorkInventorySort, parseWorkInventorySort } from './work-inventory-url-state.js';

const BACKLOG_KEYS = ['status', 'flow', 'project', 'ref', 'title', 'activity', 'updated'] as const;
const ROADMAP_KEYS = ['stage', 'project', 'id', 'title', 'promotion', 'updated'] as const;
const GRAPH_KEYS = ['status', 'project', 'id', 'title', 'progress', 'updated'] as const;

test('parseWorkInventorySort falls back on invalid key and direction', () => {
  const parsed = parseWorkInventorySort(new URLSearchParams('sort=nope&direction=sideways'), {
    validKeys: BACKLOG_KEYS,
    defaultKey: 'activity',
    defaultDirection: 'desc',
  });
  assert.deepEqual(parsed, { key: 'activity', direction: 'desc' });
});

test('sort key and direction round-trip for backlog, roadmap, and work-graphs prefixes', () => {
  const surfaces = [
    {
      name: 'backlog',
      sortParam: 'sort',
      directionParam: 'direction',
      validKeys: BACKLOG_KEYS,
      defaultKey: 'activity' as const,
      state: { key: 'project' as const, direction: 'asc' as const },
    },
    {
      name: 'roadmap',
      sortParam: 'sort',
      directionParam: 'direction',
      validKeys: ROADMAP_KEYS,
      defaultKey: 'updated' as const,
      state: { key: 'stage' as const, direction: 'asc' as const },
    },
    {
      name: 'work-graphs',
      sortParam: 'wgSort',
      directionParam: 'wgDirection',
      validKeys: GRAPH_KEYS,
      defaultKey: 'updated' as const,
      state: { key: 'progress' as const, direction: 'desc' as const },
    },
  ];

  for (const surface of surfaces) {
    const params = applyWorkInventorySort(new URLSearchParams(), surface.state, {
      sortParam: surface.sortParam,
      directionParam: surface.directionParam,
      validKeys: surface.validKeys,
      defaultKey: surface.defaultKey,
      defaultDirection: 'desc',
    });
    const roundTrip = parseWorkInventorySort(params, {
      sortParam: surface.sortParam,
      directionParam: surface.directionParam,
      validKeys: surface.validKeys,
      defaultKey: surface.defaultKey,
      defaultDirection: 'desc',
    });
    assert.deepEqual(roundTrip, surface.state, surface.name);
  }
});

test('default sort omits params so URLs stay short', () => {
  const params = applyWorkInventorySort(
    new URLSearchParams('sort=project&direction=asc'),
    { key: 'activity', direction: 'desc' },
    {
      validKeys: BACKLOG_KEYS,
      defaultKey: 'activity',
      defaultDirection: 'desc',
    },
  );
  assert.equal(params.get('sort'), null);
  assert.equal(params.get('direction'), null);
});
