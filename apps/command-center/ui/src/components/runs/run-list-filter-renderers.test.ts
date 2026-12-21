import assert from 'node:assert/strict';
import test from 'node:test';

import { litText } from '../../testing/lit-text.js';

import { renderRunListFilterBar } from './run-list-filter-renderers.js';

test('the active family filter keeps an eval family distinguishable', () => {
  const noop = () => undefined;
  const text = litText(
    renderRunListFilterBar({
      history: false,
      showStatus: false,
      statusFilter: 'all',
      statusPills: [],
      laneFilter: 'all',
      lanePills: [],
      familyFilter: 'experiment-0123456789abcdef0123',
      tagFilter: '',
      quickTags: [],
      hasFilters: true,
      actionInProgress: false,
      setStatusFilter: noop,
      setLaneFilter: noop,
      toggleTag: noop,
      clearHistory: noop,
      clearFamilyFilter: noop,
      clearFilters: noop,
      startCleanup: noop,
    }),
  );
  assert.match(text, /Family experiment-01234567 ×/);
});
