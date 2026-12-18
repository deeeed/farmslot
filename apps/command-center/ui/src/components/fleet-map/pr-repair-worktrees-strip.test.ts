import assert from 'node:assert/strict';
import test from 'node:test';

import { nothing } from 'lit';

import {
  type FleetPRRepairWorktreeHost,
  type PRMonitor,
  projectFleetPRRepairWorktrees,
} from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

import { renderRepairWorktreesStrip } from './pr-repair-worktrees-strip-view.js';

const NOW = Date.parse('2026-12-18T12:00:00.000Z');

function monitor(id: string, pr: number, state: 'active' | 'idle', workspaceId: string): PRMonitor {
  return {
    id,
    revision: 2,
    ownerId: 'owner',
    config: {
      pr: { host: 'github.com', repo: 'deeeed/farmslot', number: pr },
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
      workspaceId,
      machine: 'macwork',
      tier: state === 'active' ? 'tier-b' : 'tier-a',
      checkoutPath: `/farm/.pr-repair-workspaces/${workspaceId}/source`,
      headSha: 'abc',
      headBranch: 'feat/x',
      state,
      diskBytes: 4 * 1024 * 1024,
      createdAt: '2026-12-18T11:00:00.000Z',
      lastUsedAt: '2026-12-18T11:50:00.000Z',
      idleExpiresAt: '2026-12-18T12:10:00.000Z',
    },
  };
}

function host(): FleetPRRepairWorktreeHost {
  const projected = projectFleetPRRepairWorktrees([
    monitor('m-idle', 11, 'idle', 'ws-idle'),
    monitor('m-active', 12, 'active', 'ws-active'),
  ]).get('macwork');
  assert.ok(projected);
  return projected;
}

test('strip renders nothing for hosts without materialized worktrees', () => {
  const state = { pruning: new Set<string>(), now: NOW, onPrune: () => {} };
  assert.equal(renderRepairWorktreesStrip(undefined, state), nothing);
  assert.equal(renderRepairWorktreesStrip({ ...host(), count: 0, entries: [] }, state), nothing);
});

test('strip lists PR deep links, tiers, TTL, disk and guards prune for active repair', () => {
  const strip = renderRepairWorktreesStrip(host(), {
    pruning: new Set(),
    now: NOW,
    onPrune: () => {},
  });
  const text = litText(strip).replace(/\s+/g, ' ');
  assert.match(text, /Ephemeral Repair Worktrees/);
  assert.match(text, /8\.0 MB retained, 1 active/);
  assert.match(text, /farmslot#11<\/a> .*?idle 10m left/);
  // The countdown follows the caller clock without new monitor data.
  assert.match(
    litText(
      renderRepairWorktreesStrip(host(), {
        pruning: new Set(),
        now: NOW + 10 * 60_000,
        onPrune: () => {},
      }),
    ),
    /idle TTL expired/,
  );
  assert.match(text, /#prs\?prScope=monitored&repo=deeeed%2Ffarmslot&pr=11&prPane=monitoring/);
  assert.match(text, /farmslot#11<\/a> .*?>A<.*?idle 10m left<.*?4\.0 MB</);
  assert.match(text, /farmslot#12<\/a> .*?>B<.*?active repair<.*?4\.0 MB</);
  assert.match(text, /title=Prune ws-idle on macwork/);
  assert.match(text, /title=An active repair owns this worktree/);
  // `?disabled` bindings in entry order: idle entry enabled, active entry disabled.
  assert.deepEqual(disabledBindings(strip), [false, true]);
});

/** Collects `?disabled=${...}` binding values from a lit template tree, in render order. */
function disabledBindings(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(disabledBindings);
  if (!value || typeof value !== 'object' || !('strings' in value) || !('values' in value))
    return [];
  const { strings, values } = value as { strings: readonly string[]; values: unknown[] };
  return values.flatMap((bound, index) =>
    strings[index]?.trimEnd().endsWith('?disabled=') ? [bound] : disabledBindings(bound),
  );
}

test('strip shows in-flight prune and gateway errors', () => {
  const text = litText(
    renderRepairWorktreesStrip(host(), {
      pruning: new Set(['ws-idle']),
      failure: { workspaceId: 'ws-idle', message: 'Monitor changed; refresh before pruning' },
      now: NOW,
      onPrune: () => {},
    }),
  ).replace(/\s+/g, ' ');
  assert.match(text, /Pruning\.\.\./);
  assert.match(text, /ws-idle: Monitor changed; refresh before pruning/);
  // A failure for a workspace this host does not hold never renders here.
  const other = litText(
    renderRepairWorktreesStrip(host(), {
      pruning: new Set(),
      failure: { workspaceId: 'ws-elsewhere', message: 'boom' },
      now: NOW,
      onPrune: () => {},
    }),
  );
  assert.doesNotMatch(other, /boom/);
});
