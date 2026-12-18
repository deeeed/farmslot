import assert from 'node:assert/strict';
import { test } from 'node:test';

import { filterDecisionsForGlobalFilters } from './decision-filters.js';

test('decision filter keeps slotless gates and scopes slot gates by project and machine', () => {
  const decisions: { id: string; slotId: string | null }[] = [
    { id: 'a', slotId: 'mac1-ff-1' },
    { id: 'b', slotId: 'mac2-ff-1' },
    { id: 'c', slotId: null },
    { id: 'd', slotId: 'mac1-unknown' },
  ];
  const projects = new Map([
    ['mac1-ff-1', 'farm'],
    ['mac2-ff-1', 'mobile'],
  ]);
  const ids = (projectsFilter: string[], machines: string[]) =>
    filterDecisionsForGlobalFilters(
      decisions,
      { projects: projectsFilter, machines },
      projects,
    ).map((d) => d.id);
  assert.deepEqual(ids([], []), ['a', 'b', 'c', 'd']);
  assert.deepEqual(ids([], ['mac1']), ['a', 'c', 'd']);
  // Unknown project for a slot stays visible, matching the Inbox before the extraction.
  assert.deepEqual(ids(['farm'], []), ['a', 'c', 'd']);
  assert.deepEqual(ids(['mobile'], ['mac1']), ['c', 'd']);
});
