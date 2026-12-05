import { strict as assert } from 'node:assert';
import test from 'node:test';

import {
  CONFIG_SIDEBAR_POLICIES,
  type ConfigSearchablePool,
  type ConfigSearchableProject,
  filterConfigSidebar,
} from './config-search-model.js';

const POOLS: readonly ConfigSearchablePool[] = [
  {
    machine: 'runner-mac-01',
    project: 'acme-mobile',
    host: 'runner-mac-01.local',
    slots: [{ id: 'slot-ios-1' }, { id: 'slot-ios-2' }],
  },
  {
    machine: 'runner-linux-02',
    project: 'acme-api',
    host: '10.0.0.42',
    slots: [{ id: 'slot-api-1' }],
  },
];

const PROJECTS: readonly ConfigSearchableProject[] = [
  { name: 'acme-mobile' },
  { name: 'acme-api' },
  { name: 'docs-portal' },
];

test('filterConfigSidebar returns all items when query is empty or whitespace', () => {
  const result = filterConfigSidebar({
    query: '   ',
    pools: POOLS,
    projects: PROJECTS,
    policies: CONFIG_SIDEBAR_POLICIES,
  });

  assert.equal(result.hasQuery, false);
  assert.equal(result.pools.length, 2);
  assert.equal(result.projects.length, 3);
  assert.equal(result.policies.length, CONFIG_SIDEBAR_POLICIES.length);
  assert.equal(result.totalMatches, 2 + 3 + CONFIG_SIDEBAR_POLICIES.length);
});

test('filterConfigSidebar matches machine names and slot IDs case-insensitively', () => {
  const byMachine = filterConfigSidebar({
    query: 'LINUX',
    pools: POOLS,
    projects: PROJECTS,
    policies: CONFIG_SIDEBAR_POLICIES,
  });
  assert.equal(byMachine.hasQuery, true);
  assert.deepEqual(
    byMachine.pools.map((p) => p.machine),
    ['runner-linux-02'],
  );
  assert.equal(byMachine.projects.length, 0);
  assert.equal(byMachine.policies.length, 0);
  assert.equal(byMachine.totalMatches, 1);

  const bySlot = filterConfigSidebar({
    query: 'SLOT-IOS-2',
    pools: POOLS,
    projects: PROJECTS,
    policies: CONFIG_SIDEBAR_POLICIES,
  });
  assert.deepEqual(
    bySlot.pools.map((p) => p.machine),
    ['runner-mac-01'],
  );
  assert.equal(bySlot.totalMatches, 1);
});

test('filterConfigSidebar matches project names and policy labels/keywords', () => {
  const byProject = filterConfigSidebar({
    query: 'docs',
    pools: POOLS,
    projects: PROJECTS,
    policies: CONFIG_SIDEBAR_POLICIES,
  });
  assert.deepEqual(
    byProject.projects.map((p) => p.name),
    ['docs-portal'],
  );
  assert.equal(byProject.pools.length, 0);
  assert.equal(byProject.totalMatches, 1);

  const byPolicyLabel = filterConfigSidebar({
    query: 'llm',
    pools: POOLS,
    projects: PROJECTS,
    policies: CONFIG_SIDEBAR_POLICIES,
  });
  assert.deepEqual(
    byPolicyLabel.policies.map((p) => p.id),
    ['llm'],
  );
  assert.equal(byPolicyLabel.totalMatches, 1);

  const byPolicyKeyword = filterConfigSidebar({
    query: 'alerts',
    pools: POOLS,
    projects: PROJECTS,
    policies: CONFIG_SIDEBAR_POLICIES,
  });
  assert.deepEqual(
    byPolicyKeyword.policies.map((p) => p.id),
    ['settings'],
  );
});

test('filterConfigSidebar returns zero totalMatches when nothing matches', () => {
  const none = filterConfigSidebar({
    query: 'zzzz-no-match',
    pools: POOLS,
    projects: PROJECTS,
    policies: CONFIG_SIDEBAR_POLICIES,
  });

  assert.equal(none.hasQuery, true);
  assert.equal(none.pools.length, 0);
  assert.equal(none.projects.length, 0);
  assert.equal(none.policies.length, 0);
  assert.equal(none.totalMatches, 0);
});
