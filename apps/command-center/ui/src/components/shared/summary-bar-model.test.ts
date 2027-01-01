import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { GitHubRateLimitPayload } from '@farmslot/protocol';

import { gatewayHostLabel, githubQuotaView, shellActivityCounts } from './summary-bar-model.js';

const NOW = Date.parse('2026-12-18T12:00:00Z');
const LATER = '2026-12-18T13:00:00Z';

function quota(remaining: number, limit = 5000, resetAt = LATER): GitHubRateLimitPayload {
  return {
    resource: 'graphql',
    remaining,
    limit,
    resetAt,
    percentUsed: limit > 0 ? ((limit - remaining) / limit) * 100 : 0,
  };
}

test('activity counts split running vs waiting sessions, active vs gated runs, and Needs you', () => {
  const counts = shellActivityCounts({
    sessions: [
      { state: 'running' },
      { state: 'running' },
      { state: 'running', workerManaged: true },
      { state: 'idle' },
      { state: 'waiting', pendingRequestSince: '2026-12-18T11:55:00Z' },
      { state: 'waiting', queuedCount: 1 },
      { state: 'idle', queuedCount: 2 },
    ],
    waitingSessions: 1,
    activeRuns: [
      { status: 'monitoring' },
      { status: 'failed' },
      { status: 'blocked' },
      { status: 'human-gating' },
      { status: 'reviewing' },
    ],
    needsYou: 4,
  });
  assert.deepEqual(counts, {
    sessionsRunning: 4,
    sessionsWaiting: 1,
    runsActive: 4,
    runsGated: 2,
    needsYou: 4,
  });
});

test('GitHub quota chip warns only below 20% remaining or on an unusable observation', () => {
  assert.equal(githubQuotaView(null, NOW), null);
  assert.equal(githubQuotaView(quota(4765), NOW)?.warning, null);
  assert.equal(githubQuotaView(quota(1000), NOW)?.warning, null, 'exactly 20% stays quiet');
  assert.equal(githubQuotaView(quota(999), NOW)?.warning, 'warn');
  assert.equal(githubQuotaView(quota(200), NOW)?.warning, 'crit');
  assert.equal(githubQuotaView(quota(0, 0), NOW)?.warning, 'error');
  assert.equal(
    githubQuotaView(quota(10, 5000, '2026-12-18T11:00:00Z'), NOW)?.warning,
    null,
    'a passed reset window waits for the next observation instead of warning',
  );
});

test('GitHub quota view picks the lowest live bucket so healthy REST cannot hide low GraphQL', () => {
  const payload: GitHubRateLimitPayload = {
    ...quota(4900),
    resource: 'core',
    observations: [
      { ...quota(4900), resource: 'core' },
      { ...quota(500), resource: 'graphql' },
    ],
  };
  const view = githubQuotaView(payload, NOW);
  assert.equal(view?.resource, 'GraphQL');
  assert.equal(view?.remaining, 500);
  assert.equal(view?.warning, 'warn');
});

test('gateway host label keeps host:port and tolerates bare values', () => {
  assert.equal(gatewayHostLabel('wss://farm.example.ts.net:7777/ws'), 'farm.example.ts.net:7777');
  assert.equal(gatewayHostLabel(''), 'gateway');
  assert.equal(gatewayHostLabel('not a url'), 'not a url');
});
