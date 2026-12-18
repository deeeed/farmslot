import assert from 'node:assert/strict';
import test from 'node:test';

import { type PRMonitor, projectFleetPRRepairWorktrees } from '@farmslot/protocol';

import {
  repairWorktreeEntryDetail,
  repairWorktreeFailureForHost,
  repairWorktreeHostSummary,
  repairWorktreePruneParams,
} from './fleet-repair-worktrees-model';

const NOW = Date.parse('2026-12-18T12:00:00.000Z');

function monitor(id: string, state: 'active' | 'idle'): PRMonitor {
  return {
    id,
    revision: 5,
    ownerId: 'owner',
    config: {
      pr: { host: 'github.com', repo: 'deeeed/farmslot', number: id === 'a' ? 1 : 2 },
      account: { host: 'github.com', login: 'deeeed' },
      policy: { mode: 'notify-only' },
      pollIntervalMs: 60_000,
      watchedChecks: [],
      automaticAttemptLimit: 1,
      cooldownMs: 0,
    },
    lifecycle: 'active',
    createdAt: '2026-12-18T10:00:00.000Z',
    updatedAt: '2026-12-18T11:00:00.000Z',
    originatingRunIds: [],
    incidents: [],
    repairWorkspace: {
      workspaceId: `ws-${id}`,
      machine: 'mini',
      tier: 'tier-a',
      checkoutPath: `/farm/.pr-repair-workspaces/ws-${id}/source`,
      headSha: 'abc',
      headBranch: 'feat/x',
      state,
      diskBytes: 1024 * 1024,
      createdAt: '2026-12-18T11:00:00.000Z',
      lastUsedAt: '2026-12-18T11:50:00.000Z',
      idleExpiresAt: '2026-12-18T12:03:00.000Z',
    },
  };
}

test('host summary, entry detail and prune target match the Command Center strip', () => {
  const host = projectFleetPRRepairWorktrees([monitor('a', 'idle'), monitor('b', 'active')]).get(
    'mini',
  );
  assert.ok(host);
  assert.equal(repairWorktreeHostSummary(host), '2 worktrees, 2.0 MB, 1 active');
  const [idle, active] = host.entries;
  assert.ok(idle && active);
  assert.equal(repairWorktreeEntryDetail(idle, NOW), 'Tier A, idle 3m left, 1.0 MB');
  assert.equal(
    repairWorktreeEntryDetail(idle, NOW + 3 * 60_000),
    'Tier A, idle TTL expired, 1.0 MB',
  );
  assert.equal(repairWorktreeEntryDetail(active, NOW), 'Tier A, active repair, 1.0 MB');
  assert.equal(active.canPrune, false);
  assert.deepEqual(repairWorktreePruneParams(idle), {
    id: 'a',
    revision: 5,
    machine: 'mini',
    workspaceId: 'ws-a',
  });
});

test('a prune rejection follows its workspace and clears once the workspace leaves the host', () => {
  const host = projectFleetPRRepairWorktrees([monitor('a', 'idle'), monitor('b', 'active')]).get(
    'mini',
  );
  assert.ok(host);
  const failure = { machine: 'mini', workspaceId: 'ws-a', message: 'Monitor changed' };
  assert.equal(repairWorktreeFailureForHost(host, failure), failure);
  // ws-a pruned elsewhere: the host still holds ws-b, but the old rejection is gone.
  const afterPrune = { ...host, entries: host.entries.filter((e) => e.workspaceId !== 'ws-a') };
  assert.equal(repairWorktreeFailureForHost(afterPrune, failure), undefined);
});
