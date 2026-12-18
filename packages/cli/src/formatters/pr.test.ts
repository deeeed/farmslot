import assert from 'node:assert/strict';
import test from 'node:test';

import type { PRMonitor } from '@farmslot/protocol';

import { formatPRWatchList, formatPRWatchMonitor, formatPRWatchPrune } from './pr.js';

const NOW = Date.parse('2026-12-18T12:00:00.000Z');

function monitor(overrides: Partial<PRMonitor> = {}): PRMonitor {
  return {
    id: 'mon-1',
    revision: 4,
    ownerId: 'owner',
    config: {
      pr: { host: 'github.com', repo: 'deeeed/farmslot', number: 3044 },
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
    ...overrides,
  };
}

const workspace: NonNullable<PRMonitor['repairWorkspace']> = {
  workspaceId: 'ws-9',
  machine: 'macwork',
  tier: 'tier-b',
  checkoutPath: '/farm/.pr-repair-workspaces/ws-9/source',
  headSha: 'abc',
  headBranch: 'feat/x',
  state: 'idle',
  diskBytes: 3 * 1024 * 1024,
  createdAt: '2026-12-18T11:00:00.000Z',
  lastUsedAt: '2026-12-18T11:50:00.000Z',
  idleExpiresAt: '2026-12-18T12:05:00.000Z',
};

// Strip ANSI so assertions hold with or without color support.
const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');

test('list renders one line per monitor plus its repair worktree', () => {
  const text = plain(
    formatPRWatchList(
      [
        monitor({ repairWorkspace: workspace }),
        monitor({
          id: 'mon-0',
          lifecycle: 'paused',
          config: {
            ...monitor().config,
            pr: { host: 'github.com', repo: 'deeeed/farmslot', number: 12 },
          },
        }),
      ],
      undefined,
      NOW,
    ),
  );
  const lines = text.trim().split('\n');
  assert.match(lines[0] ?? '', /^mon-0 {2}deeeed\/farmslot#12 {2}paused/);
  assert.match(
    lines[1] ?? '',
    /^mon-1 {2}deeeed\/farmslot#3044 {2}active {2}notify-only {2}incidents:0/,
  );
  assert.equal(
    lines[2],
    '  repair worktree ws-9 on macwork: Tier B, 3.0 MB, idle 5m left, prunable',
  );
  assert.equal(plain(formatPRWatchList([], undefined, NOW)), 'No PR monitors.\n');
});

test('status shows the PR URL and a blocked prune while repair is active', () => {
  const text = plain(
    formatPRWatchMonitor(monitor({ repairWorkspace: { ...workspace, state: 'active' } }), NOW),
  );
  assert.match(text, /url: https:\/\/github\.com\/deeeed\/farmslot\/pull\/3044/);
  assert.match(
    text,
    /Tier B, 3\.0 MB, active repair, prune blocked: An active repair owns this worktree/,
  );
  assert.match(plain(formatPRWatchMonitor(monitor(), NOW)), /repair worktree: none/);
});

test('prune reports reclaimed bytes', () => {
  assert.equal(
    formatPRWatchPrune({ monitor: monitor(), pruned: true, reclaimedBytes: 2048 }),
    'Pruned repair worktree for deeeed/farmslot#3044 (reclaimed 2.0 KB).\n',
  );
  assert.equal(
    formatPRWatchPrune({ monitor: monitor(), pruned: false, reclaimedBytes: 0 }),
    'No repair worktree to prune for deeeed/farmslot#3044.\n',
  );
});
