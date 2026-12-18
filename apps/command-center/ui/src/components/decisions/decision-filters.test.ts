import assert from 'node:assert/strict';
import { test } from 'node:test';

import { filterDecisionsForGlobalFilters } from './decision-filters.js';

test('decision filter scopes gates by their observed slot, including hyphenated machines', () => {
  const decisions: { id: string; slotId: string | null }[] = [
    { id: 'a', slotId: 'my-server-1' },
    { id: 'b', slotId: 'mac2-ff-1' },
    { id: 'c', slotId: null },
    { id: 'd', slotId: 'unreported-slot' },
  ];
  const slots = [
    { slot: 'my-server-1', machine: 'my-server', project: 'farm' },
    { slot: 'mac2-ff-1', machine: 'mac2', project: 'mobile' },
  ];
  const ids = (projects: string[], machines: string[]) =>
    filterDecisionsForGlobalFilters(decisions, { projects, machines }, slots).map((d) => d.id);
  assert.deepEqual(ids([], []), ['a', 'b', 'c', 'd']);
  // `my-server-1` belongs to `my-server`; parsing the slot id would have yielded `my`.
  assert.deepEqual(ids([], ['my-server']), ['a', 'c', 'd']);
  assert.deepEqual(ids(['farm'], []), ['a', 'c', 'd']);
  assert.deepEqual(ids(['mobile'], ['my-server']), ['c', 'd']);
});
