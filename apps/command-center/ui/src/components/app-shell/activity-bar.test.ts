import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ShellRoute } from '../app-shell-nav-model.js';

import { routeShowsGlobalFilters } from './activity-bar.js';

test('global filter bar shows only on fleet-scoped routes', () => {
  const shown: ShellRoute[] = ['fleet', 'runs', 'prs', 'plan', 'backlog', 'evals'];
  const hidden: ShellRoute[] = ['native', 'drops', 'config', 'doctor', 'terminal', 'copilot'];
  for (const route of shown) assert.equal(routeShowsGlobalFilters(route), true, route);
  for (const route of hidden) assert.equal(routeShowsGlobalFilters(route), false, route);
});
