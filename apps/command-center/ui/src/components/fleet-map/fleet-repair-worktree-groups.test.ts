import assert from 'node:assert/strict';
import test from 'node:test';

import type { FleetPRRepairWorktreeHost } from '@farmslot/protocol';

import { withRepairWorktreeHosts } from './fleet-repair-worktree-groups.js';

function host(machine: string): FleetPRRepairWorktreeHost {
  return { machine, count: 1, activeCount: 0, idleCount: 1, diskBytes: 1, entries: [] };
}

const hosts = new Map([
  ['alpha', host('alpha')],
  ['zulu', host('zulu')],
]);

test('slot-less hosts with retained worktrees get their own machine group', () => {
  const groups = withRepairWorktreeHosts(
    [
      { key: 'alpha', slots: [] },
      { key: 'mike', slots: [] },
    ],
    hosts,
    {
      slotFiltered: false,
      machines: [],
    },
  );
  assert.deepEqual(
    groups.map((group) => group.key),
    ['alpha', 'mike', 'zulu'],
  );
});

test('slot filters hide worktree-only hosts and machine filters keep listed hosts', () => {
  const base = [{ key: 'mike', slots: [] }];
  assert.deepEqual(
    withRepairWorktreeHosts(base, hosts, { slotFiltered: true, machines: [] }),
    base,
  );
  assert.deepEqual(
    withRepairWorktreeHosts(base, hosts, { slotFiltered: false, machines: ['mike', 'zulu'] }).map(
      (group) => group.key,
    ),
    ['mike', 'zulu'],
  );
});
