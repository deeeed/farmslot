import assert from 'node:assert/strict';
import test from 'node:test';

import { type OperatorSnapshotResult, type Run, validateInteractiveCard } from '@farmslot/protocol';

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
  assert.match(brief, /## Interactive operator cards \(farmslot-card\)/);
  assert.match(brief, /"fenceTag": "farmslot-card"/);
  assert.match(brief, /"kind": "choice"/);
  assert.match(brief, /"kind": "dispatch"/);
  assert.match(brief, /"kind": "navigate"/);
  assert.match(brief, /"kind": "media"/);
  assert.match(brief, /"kind": "diff"/);
  assert.match(brief, /"kind": "review-gate"/);
  assert.match(brief, /"kind": "confirm"/);
  assert.match(brief, /bundleDigest/);
  assert.match(brief, /"decisionId":/);
  assert.doesNotMatch(brief, /<64-char-sha256-bundle-digest>/);
  assert.match(brief, /never execute side effects automatically/);
  assert.match(brief, /never silently merges, publishes, or resolves a gateway publish gate/);

  // Every interactive card JSON example embedded in the bootstrap brief must pass validateInteractiveCard.
  const cardsSection =
    brief.split('## Interactive operator cards (farmslot-card)')[1]?.split('\n## ')[0] ?? '';
  const jsonStart = cardsSection.indexOf('{');
  const jsonEnd = cardsSection.lastIndexOf('}');
  const parsedCardsDoc = JSON.parse(cardsSection.slice(jsonStart, jsonEnd + 1)) as {
    supportedKinds: Record<string, unknown>;
  };
  const exampleEntries = Object.entries(parsedCardsDoc.supportedKinds);
  assert.equal(exampleEntries.length, 7);
  for (const [kind, example] of exampleEntries) {
    const validated = validateInteractiveCard(example);
    assert.ok(validated, `bootstrap brief example "${kind}" must be parser-valid`);
  }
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

test('bootstrap brief bounds historical runs, strips bulky step outputs, and prioritizes active/failed roles', () => {
  const hugeOutput = 'X'.repeat(20_000);
  const doneRuns = Array.from({ length: 120 }, (_, i) => ({
    id: `run-done-${String(i).padStart(3, '0')}`,
    flowType: 'review-pr',
    status: 'done',
    prNumber: 1000 + i,
    prState: 'MERGED',
    startedAt: `2026-11-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
    completedAt: `2026-11-01T01:00:${String(i % 60).padStart(2, '0')}.000Z`,
    steps: [
      { name: 'prepare', status: 'done', durationMs: 500, outputs: { rawLog: hugeOutput } },
      { name: 'recipe', status: 'done', durationMs: 900, outputs: { transcript: hugeOutput } },
    ],
    agentContexts: [{ role: 'review', status: 'complete', slotId: 'slot-1', runner: 'codex' }],
    engineState: {
      publishGate: {
        publicationStatus: 'published',
        gateSummary: {
          kind: 'dev',
          headline: 'All gates green',
          worker: { model: 'codex', turns: 5, outcome: 'success' },
        },
        reviews: [
          { id: 'rev-1', runner: 'codex', mode: 'diff', verdict: 'approved', body: hugeOutput },
        ],
      },
    },
  }));
  // Secret positioned across the 240-char truncation boundary must be redacted before slicing.
  const secretNearBoundary = `${'A'.repeat(235)}ghp_123456789012345678901234567890`;
  const activeRun = {
    id: 'run-active-now',
    flowType: 'review-pr',
    status: 'working',
    prNumber: 9999,
    prState: 'OPEN',
    startedAt: '2026-12-01T00:00:00.000Z',
    steps: [
      {
        name: 'prepare',
        status: 'running',
        detail: secretNearBoundary,
        outputs: { rawLog: hugeOutput },
      },
      { name: 'recipe', status: 'running', outputs: { transcript: hugeOutput } },
    ],
    agentContexts: [
      { role: 'implementer', status: 'working', slotId: 'slot-live', runner: 'pi' },
      { role: 'reviewer', status: 'failed', slotId: 'slot-failed-role', runner: 'codex' },
    ],
    engineState: {
      publishGate: {
        publicationStatus: 'pending-approval',
        gateSummary: {
          kind: 'dev',
          headline: 'Waiting on live check',
          worker: { model: 'pi', turns: 3, outcome: 'success' },
        },
        reviews: [{ id: 'rev-2', runner: 'claude', mode: 'diff', verdict: 'changes-requested' }],
      },
    },
  };

  const brief = buildCopilotBootstrapBrief({
    generatedAt: '2026-12-01T02:00:00.000Z',
    runtime: {
      runner: 'pi',
      model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234',
      safetyTier: 'dangerous',
    },
    checkout: testCheckout('/operator/farmslot'),
    operator: {
      generatedAt: '2026-12-01T02:00:00.000Z',
      sources: {},
      counts: {
        totalSlots: 1,
        readySlots: 0,
        busySlots: 1,
        heldSlots: 0,
        activeRuns: 1,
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
    savedMemory: 'M'.repeat(40_000),
    runs: [...doneRuns, activeRun] as unknown as Run[],
    workload: testWorkload(true),
    backlog: { queue: [] },
    roadmap: 'R'.repeat(30_000),
    cadence: { watch: '30s' },
  });

  // Huge historical payload (>7 MB raw) is compacted dramatically.
  assert.ok(brief.length < 96_000, `expected bounded brief < 96 KB, got ${brief.length} chars`);
  assert.doesNotMatch(brief, /X{100}/);
  // Active run, active role, failed role (not crowded out by 120 complete roles), and real publishGate fields are retained.
  assert.match(brief, /run-active-now/);
  assert.match(brief, /slot-live/);
  assert.match(brief, /slot-failed-role/);
  assert.match(brief, /pending-approval/);
  assert.match(brief, /Waiting on live check/);
  assert.match(brief, /changes-requested/);
  // Boundary-spanning secret is redacted before truncation (no partial ghp_ prefix leaked).
  assert.doesNotMatch(brief, /ghp_/);
  // Omission counts and truncation markers are explicitly surfaced.
  assert.match(brief, /"total": 122/);
  assert.match(brief, /"omitted": 92/);
  assert.match(brief, /truncated/);
});

test('bootstrap brief deduplicates projects, compacts slots to 1-line strings, and embeds typed gateway RPC command', (t) => {
  const previousGwUrl = process.env.GW_URL;
  process.env.GW_URL = 'wss://other-farm.example:9999';
  t.after(() => {
    if (previousGwUrl === undefined) delete process.env.GW_URL;
    else process.env.GW_URL = previousGwUrl;
  });
  const operator: OperatorSnapshotResult = {
    generatedAt: '2026-12-01T03:00:00.000Z',
    sources: {},
    counts: {
      totalSlots: 2,
      readySlots: 2,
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
  };
  const brief = buildCopilotBootstrapBrief({
    generatedAt: '2026-12-01T03:00:00.000Z',
    gatewayPort: '8844',
    runtime: {
      runner: 'pi',
      model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234',
      safetyTier: 'dangerous',
    },
    checkout: testCheckout('/operator/farmslot'),
    operator,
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
        name: 'audiolab-farm',
        defaultBranch: 'main',
        runtimeDir: '.sandbox/audiolab/agent',
        artifactDir: '.sandbox/audiolab/worker-task',
        slots: [
          {
            slot: 'macpro-al-1',
            machine: 'macpro',
            repo: '/Volumes/FD/farm/audiolab-1',
            branch: 'main',
            health: {
              ssh: 'OK',
              device: '-',
              devserver: 'OFF',
              cdp: '-',
              fixtures: 'OK',
            },
          },
          {
            slot: 'macpro-al-2',
            machine: 'macpro',
            repo: '/Volumes/FD/farm/audiolab-2',
            branch: 'main',
            health: {
              ssh: '-',
              device: '-',
              devserver: '-',
              cdp: '-',
              fixtures: '-',
            },
          },
        ],
        healthChecks: ['devserver'],
        defaults: {},
      },
      {
        name: 'audiolab-farm',
        defaultBranch: 'main',
        runtimeDir: '.sandbox/audiolab/agent',
        artifactDir: '.sandbox/audiolab/worker-task',
        slots: [],
        healthChecks: [],
        defaults: {},
      },
    ],
  });

  // Duplicate project entries are deduplicated by project name.
  const projectMatches = brief.match(/"name": "audiolab-farm"/g) ?? [];
  assert.equal(projectMatches.length, 1);

  // Slots are compacted into single-line strings preserving slot, machine, branch, repo, and compact health.
  assert.match(
    brief,
    /"macpro-al-1 @macpro \[main\] \/Volumes\/FD\/farm\/audiolab-1 ssh:OK devserver:OFF fixtures:OK"/,
  );
  assert.match(brief, /"macpro-al-2 @macpro \[main\] \/Volumes\/FD\/farm\/audiolab-2 unknown"/);
  assert.doesNotMatch(brief, /"devserver": "OFF"/);

  // Typed gateway RPC command pins to this gateway's localhost profile URL and unsets conflicting GW_URL.
  assert.match(
    brief,
    /env -u GW_URL FARMSLOT_HOME=\/home\/operator\/\.farmslot farmslot --url ws:\/\/localhost:8844 --json rpc <method> '<json>'/,
  );
  assert.match(brief, /"localUrl": "ws:\/\/localhost:8844"/);
  assert.doesNotMatch(brief, /other-farm\.example/);
  assert.doesNotMatch(brief, /--url ws:\/\/127\.0\.0\.1/);
  const expectedMethods = [
    'operator.snapshot',
    'run.contextBundle',
    'run.recoveryProposal',
    'fleet.status',
    'run.list',
    'run.get',
    'decision.list',
    'backlog.list',
    'dispatch.queue.list',
    'gateway.doctor',
    'node.health.all',
    'copilot.status',
  ];
  const readOnlySectionMatch = brief.match(/"readOnlyMethods": (\[[\s\S]*?\])/);
  assert.ok(readOnlySectionMatch, 'expected readOnlyMethods array in bootstrap brief');
  const readOnlyMethods = JSON.parse(readOnlySectionMatch[1]!) as string[];
  for (const method of expectedMethods) {
    assert.ok(
      readOnlyMethods.includes(method),
      `expected ${method} in readOnlyMethods, got ${JSON.stringify(readOnlyMethods)}`,
    );
  }
  const fleetStatusIdx = readOnlyMethods.indexOf('fleet.status');
  assert.ok(fleetStatusIdx >= 0, 'expected fleet.status in readOnlyMethods');
  for (const fastMethod of ['operator.snapshot', 'run.contextBundle', 'run.recoveryProposal']) {
    const idx = readOnlyMethods.indexOf(fastMethod);
    assert.ok(idx >= 0, `expected ${fastMethod} in readOnlyMethods`);
    assert.ok(
      idx < fleetStatusIdx,
      `expected ${fastMethod} (index ${idx}) before fleet.status (index ${fleetStatusIdx})`,
    );
  }
  assert.match(brief, /"fastPathRecipes": \{/);
  assert.match(brief, /"fleetAndActiveRunsOverview": \{/);
  assert.match(brief, /activeRuns is capped at 50/);
  assert.match(brief, /fleet\.checkedAt/);
  assert.match(brief, /"singleRunDeepDive": \{/);
  assert.match(brief, /gateway-local files under the farm root tasks dirs/);
  assert.match(brief, /"blockedOrFailedRunRecovery": \{/);
  assert.match(brief, /Use ONLY when diagnosing a blocked or failed run/);
  assert.match(brief, /"slotHostAndProviderHealth": \{/);
  assert.match(brief, /node\.health\.all/);
  assert.match(brief, /copilot\.status/);
  assert.match(brief, /\.fleet\.slots\[\]/);
  assert.match(brief, /"speedGuardrails": \[/);
  assert.match(brief, /NEVER run `find` across `~\/dev\/\*`/);
  assert.match(brief, /NEVER dump unfiltered `run\.list` or `fleet\.status` to stdout/);
  assert.match(brief, /Keep overview turns to 1-2 RPC calls \(<10s\)/);
  assert.match(brief, /"path": "\/operator\/farmslot\/\.agents\/skills\/fs-copilot\/SKILL\.md"/);
  assert.doesNotMatch(brief, /slot\.check/);
  assert.match(
    brief,
    /On initial boot, read this brief once, reply with a single brief ready line/,
  );
  assert.match(brief, /health\.ssh in fleet\.status is a legacy field name/);
  assert.match(brief, /WebSocket node-link/);
});

test('bootstrap brief falls back to relative fs-copilot skill path when checkout path is empty', () => {
  const brief = buildCopilotBootstrapBrief({
    generatedAt: '2026-12-02T00:00:00.000Z',
    runtime: {
      runner: 'pi',
      model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234',
      safetyTier: 'sandboxed',
    },
    checkout: { ...testCheckout(''), path: '' },
    operator: {
      generatedAt: '2026-12-02T00:00:00.000Z',
      sources: {},
      counts: {
        totalSlots: 0,
        readySlots: 0,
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
  });
  assert.match(brief, /"path": "\.agents\/skills\/fs-copilot\/SKILL\.md"/);
});
