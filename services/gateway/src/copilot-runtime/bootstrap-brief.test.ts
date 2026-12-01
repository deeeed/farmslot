import assert from 'node:assert/strict';
import test from 'node:test';

import type { OperatorSnapshotResult, Run } from '@farmslot/protocol';

import { buildCopilotBootstrapBrief, sanitizeRepoIdentity } from './bootstrap-brief.js';
import { testCheckout, testWorkload } from './test-helpers.js';

test('bootstrap brief includes every required projection and excludes secrets', () => {
  const operator = {
    generatedAt: '2026-08-12T00:00:00.000Z',
    sources: {},
    counts: {
      totalSlots: 1,
      readySlots: 0,
      busySlots: 1,
      heldSlots: 0,
      activeRuns: 1,
      queuedItems: 1,
      pendingDecisions: 1,
      recentEvents: 1,
    },
    fleet: {},
    machines: [],
    activeRuns: [],
    queue: [],
    pendingDecisions: [{ id: 'decision', type: 'test', title: 'Choose', actions: [] }],
    recentEvents: [],
  } as unknown as OperatorSnapshotResult;
  const run = {
    id: 'run-1',
    flowType: 'review-pr',
    status: 'working',
    prNumber: 42,
    reviewValidationDepth: 'full-live',
    steps: [
      { name: 'prepare', status: 'running' },
      { name: 'recipe', status: 'running' },
    ],
    agentContexts: [
      { role: 'review', status: 'working', slotId: 'slot-1', target: { target: 'pane' } },
      { role: 'review-fix', status: 'working', slotId: 'slot-1' },
      { role: 'ci-fix', status: 'waiting', slotId: 'slot-1' },
    ],
  } as unknown as Run;
  const brief = buildCopilotBootstrapBrief({
    generatedAt: '2026-08-12T00:00:00.000Z',
    runtime: {
      runner: 'cursor',
      model: 'test-model',
      safetyTier: 'sandboxed',
      nativeSession: { sessionId: 'singleton', executionNodeId: 'local' },
    },
    checkout: testCheckout('/operator/farmslot'),
    operator,
    screenEvidence: { surfaceId: 'fleet', text: 'visible screen' },
    observerEvidence: { events: [{ summary: 'observer event' }] },
    savedMemory: 'saved memory token=ghp_12345678901234567890',
    runs: [run],
    workload: testWorkload(true),
    backlog: { queue: [{ id: 'backlog-1' }] },
    roadmap: 'roadmap item 16',
    cadence: { watch: '30s' },
  });
  for (const heading of [
    'Current Command Center screen evidence',
    'Observer evidence',
    'Saved Co-Pilot memory',
    'Full agent-role inventory',
    'Pending decisions',
    'Backlog and dispatch queue',
    'Roadmap',
    'PR and review state',
    'Recipe executions',
    'Prepare and dev-server activity',
    'Fleet and host workload pressure',
    'Checkout state',
    'Watch cadence',
    'Authority rules',
  ]) {
    assert.match(brief, new RegExp(`## ${heading}`));
  }
  assert.match(brief, /review-pr/);
  assert.match(brief, /review-fix/);
  assert.match(brief, /ci-fix/);
  assert.match(brief, /full-live/);
  assert.doesNotMatch(brief, /ghp_/);
  assert.match(brief, /\[REDACTED\]/);
  assert.match(brief, /## Orchestrator diagnostic playbook/);
});

test('bootstrap brief includes farm project topology and monitoring log paths when supplied', () => {
  const brief = buildCopilotBootstrapBrief({
    generatedAt: '2026-12-01T00:00:00.000Z',
    runtime: {
      runner: 'pi',
      model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234',
      safetyTier: 'dangerous',
    },
    checkout: testCheckout('/operator/farmslot'),
    operator: {
      generatedAt: '2026-12-01T00:00:00.000Z',
      sources: {},
      counts: {
        totalSlots: 1,
        readySlots: 1,
        busySlots: 0,
        heldSlots: 0,
        activeRuns: 0,
        queuedItems: 0,
        pendingDecisions: 0,
        recentEvents: 0,
      },
      fleet: {},
      machines: [],
      activeRuns: [],
      queue: [],
      pendingDecisions: [],
      recentEvents: [],
    } as unknown as OperatorSnapshotResult,
    screenEvidence: null,
    observerEvidence: [],
    savedMemory: '',
    runs: [],
    workload: testWorkload(true),
    backlog: { queue: [] },
    roadmap: '',
    cadence: { watch: '30s' },
    monitoringPaths: {
      home: '/home/operator/.farmslot',
      logsDir: '/home/operator/.farmslot/state/logs',
      extraLogDirs: [],
      runArchiveDir: '/home/operator/.farmslot/data/run-archive',
      copilotRuntimeDir: '/home/operator/.farmslot/state/copilot-runtime',
      projectsDir: '/home/operator/.farmslot/config/projects',
      poolDir: '/home/operator/.farmslot/config/pool',
    },
    projectsTopology: [
      {
        name: 'farmslot-farm',
        repoIdentity: sanitizeRepoIdentity(
          'https://operator:supersecret@github.com/deeeed/farmslot.git',
        ),
        defaultBranch: 'main',
        ciRepo: 'deeeed/farmslot',
        packRoot: '/home/operator/.farmslot/config/projects/farmslot-farm',
        configPath: '/home/operator/.farmslot/config/projects/farmslot-farm/project.json',
        runtimeDir: '.sandbox/farmslot-farm/agent',
        artifactDir: '.sandbox/farmslot-farm/worker-task',
        slots: [
          {
            slot: 'macpro-ff-1',
            machine: 'macpro',
            repo: '/Volumes/FD/farm/farmslot-1',
            branch: 'main',
            health: 'ready',
          },
        ],
        healthChecks: ['gateway'],
        defaults: {},
      },
    ],
  });
  assert.match(brief, /## Monitoring and log paths/);
  assert.match(brief, /## Farm and project monitoring map/);
  assert.match(brief, /farmslot-farm\/project\.json/);
  assert.match(brief, /\/Volumes\/FD\/farm\/farmslot-1/);
  assert.match(brief, /https:\/\/github\.com\/deeeed\/farmslot\.git/);
  assert.doesNotMatch(brief, /supersecret/);
  assert.match(brief, /\/home\/operator\/\.farmslot\/state\/logs/);
});
