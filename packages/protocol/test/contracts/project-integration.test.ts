import assert from 'node:assert/strict';
import test from 'node:test';

import { resourceQuery } from '../../src/client-cache/index.js';
import {
  Methods,
  PROJECT_INTEGRATION_CAPABILITY_IDS,
  PROJECT_INTEGRATION_LEVEL_LABELS,
  projectIntegrationLevelLabel,
  ProjectMethods,
} from '../../src/index.js';

test('project integration constants and method registry stay aligned', () => {
  assert.equal(Methods.PROJECT_INTEGRATION_STATUS, 'project.integrationStatus');
  assert.equal(ProjectMethods.integrationStatus, Methods.PROJECT_INTEGRATION_STATUS);
  assert.deepEqual(PROJECT_INTEGRATION_CAPABILITY_IDS, [
    'hooks-slots',
    'recipes',
    'templates-gate',
    'debrief-retros',
    'learnings',
    'skills-docs',
  ]);
  assert.equal(projectIntegrationLevelLabel(1), PROJECT_INTEGRATION_LEVEL_LABELS[1]);
  assert.equal(projectIntegrationLevelLabel(5), 'L5 Full Loop');
});

test('project.integrationStatus client-cache query validates project selector and dependencies', () => {
  const all = resourceQuery(Methods.PROJECT_INTEGRATION_STATUS);
  assert.deepEqual(all.params, {});
  assert.equal(all.requiresObservedRead, true);
  assert.ok(all.dependencies.some((dep) => dep.family === 'configuration'));
  assert.ok(all.dependencies.some((dep) => dep.family === 'sources'));
  assert.ok(!all.dependencies.some((dep) => dep.family === 'slots'));

  const single = resourceQuery(Methods.PROJECT_INTEGRATION_STATUS, { project: 'farmslot-farm' });
  assert.deepEqual(single.params, { project: 'farmslot-farm' });
  assert.ok(
    single.dependencies.some(
      (dep) =>
        dep.family === 'configuration' && 'project' in dep && dep.project === 'farmslot-farm',
    ),
  );

  assert.throws(() => resourceQuery(Methods.PROJECT_INTEGRATION_STATUS, { project: '../escape' }));
  assert.throws(() =>
    resourceQuery(Methods.PROJECT_INTEGRATION_STATUS, { unexpected: true } as Record<
      string,
      unknown
    >),
  );
});
