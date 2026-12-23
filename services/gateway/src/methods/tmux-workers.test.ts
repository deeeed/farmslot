import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  AgentContextTarget,
  FleetStatus,
  NodeTmuxPane,
  PoolConfig,
  Run,
} from '@farmslot/protocol';

import { TMUX_FIELD_SEPARATOR } from '../core/tmux-fields.js';

import { parseCapturedAgentPaneTarget } from './dispatch/role-target.js';
import {
  buildSessionCorrelation,
  tmuxWorkerAllowedByConfig,
  tmuxWorkerFromNodePane,
  workerDiscoveryNodeIds,
} from './tmux-workers.js';

function fleet(): FleetStatus {
  return {
    checkedAt: '2026-05-22T00:00:00.000Z',
    slots: [
      {
        slot: 'runner-mobile-1',
        machine: 'runner-local',
        platform: 'ios',
        project: 'example-mobile',
        health: { ssh: 'LOCAL', device: '-', devserver: '-', cdp: '-', fixtures: '-' },
        branch: 'main',
        agent: 'working',
        enabled: true,
        dispatchable: false,
        lifecycle: 'busy',
        phase: 'working',
        warm: false,
        taskId: null,
        taskFile: null,
        currentRunId: 'run-1',
        currentFamilyId: 'family-1',
        dispatchedAt: null,
        completedAt: null,
        runner: 'codex',
        model: 'gpt-5.5',
        deviceName: null,
        taskPhase: null,
        taskStepProgress: null,
      },
    ],
    summary: {
      total: 1,
      ready: 0,
      busy: 1,
      held: 0,
      manual: 0,
      disabled: 0,
      blocked: 0,
      warmCount: 0,
    },
  };
}

test('F414 worker discovery skips disabled, empty and unconnected pool machines', () => {
  const pool = (machine: string, enabled: boolean): PoolConfig => ({
    machine,
    project: 'farm',
    platform: 'mac',
    os: 'darwin',
    host: machine,
    sshUser: 'fixture',
    slots: [
      {
        id: machine,
        enabled,
        mode: 'dispatch',
        project: 'farm',
        repo: '/fixture',
        session: machine,
      },
    ],
  });
  const pools = [
    pool('online', true),
    pool('never-connected', true),
    pool('farmslot-demo', false),
    { ...pool('localhost', true), slots: [] },
  ];
  assert.deepEqual(
    workerDiscoveryNodeIds(pools, new Set(['online', 'farmslot-demo', 'localhost']), new Set()),
    ['online'],
  );
  assert.deepEqual(
    workerDiscoveryNodeIds(pools, new Set(), new Set(['named-offline'])),
    ['named-offline'],
    'explicit source reads retain their strict availability contract',
  );
});

test('buildSessionCorrelation maps pool sessions to active run and family metadata', () => {
  const pools: PoolConfig[] = [
    {
      machine: 'runner-local',
      project: 'example-mobile',
      platform: 'ios',
      os: 'darwin',
      host: 'localhost',
      sshUser: 'example',
      slots: [
        {
          id: 'runner-mobile-1',
          enabled: true,
          mode: 'dispatch',
          project: 'example-mobile',
          repo: '/repo',
          session: 'mm-1',
        },
      ],
    },
  ];

  assert.deepEqual(buildSessionCorrelation(pools, fleet()).get('runner-local')?.get('mm-1'), {
    slotId: 'runner-mobile-1',
    runId: 'run-1',
    familyId: 'family-1',
    activityHint: 'active',
  });
});

test('buildSessionCorrelation falls back to active run store data when fleet slot state is stale', () => {
  const pools: PoolConfig[] = [
    {
      machine: 'runner-local',
      project: 'example-mobile',
      platform: 'ios',
      os: 'darwin',
      host: 'localhost',
      sshUser: 'example',
      slots: [
        {
          id: 'runner-mobile-1',
          enabled: true,
          mode: 'dispatch',
          project: 'example-mobile',
          repo: '/repo',
          session: 'mm-1',
        },
      ],
    },
  ];
  const staleFleet = {
    ...fleet(),
    slots: [
      {
        ...fleet().slots[0],
        lifecycle: 'ready' as const,
        currentRunId: null,
        currentFamilyId: null,
      },
    ],
  };

  assert.deepEqual(
    buildSessionCorrelation(pools, staleFleet, [
      {
        id: 'run-active',
        familyId: 'family-active',
        status: 'reviewing',
        slotId: 'runner-mobile-1',
      } as Run,
    ])
      .get('runner-local')
      ?.get('mm-1'),
    {
      slotId: 'runner-mobile-1',
      runId: 'run-active',
      familyId: 'family-active',
      activityHint: 'active',
    },
  );
});

test('buildSessionCorrelation captures the active run runner for per-runner pane-retirement', () => {
  const pools: PoolConfig[] = [
    {
      machine: 'runner-local',
      project: 'example-mobile',
      platform: 'ios',
      os: 'darwin',
      host: 'localhost',
      sshUser: 'example',
      slots: [
        {
          id: 'runner-mobile-1',
          enabled: true,
          mode: 'dispatch',
          project: 'example-mobile',
          repo: '/repo',
          session: 'mm-1',
        },
      ],
    },
  ];
  const staleFleet = {
    ...fleet(),
    slots: [{ ...fleet().slots[0], lifecycle: 'ready' as const, currentRunId: null }],
  };

  const correlation = buildSessionCorrelation(pools, staleFleet, [
    {
      id: 'run-active',
      status: 'reviewing',
      slotId: 'runner-mobile-1',
      metrics: { runner: 'claude' },
    } as Run,
  ])
    .get('runner-local')
    ?.get('mm-1');

  assert.equal(correlation?.runner, 'claude');
});

test('buildSessionCorrelation records the worker pane from the primary agent context', () => {
  const pools: PoolConfig[] = [
    {
      machine: 'runner-local',
      project: 'example-mobile',
      platform: 'ios',
      os: 'darwin',
      host: 'localhost',
      sshUser: 'example',
      slots: [
        {
          id: 'runner-mobile-1',
          enabled: true,
          mode: 'dispatch',
          project: 'example-mobile',
          repo: '/repo',
          session: 'mm-1',
        },
      ],
    },
  ];
  const staleFleet = {
    ...fleet(),
    slots: [{ ...fleet().slots[0], lifecycle: 'ready' as const, currentRunId: null }],
  };

  const correlation = buildSessionCorrelation(pools, staleFleet, [
    {
      id: 'run-active',
      status: 'reviewing',
      slotId: 'runner-mobile-1',
      metrics: { runner: 'claude' },
      agentContexts: [
        {
          id: 'ctx-1',
          role: 'primary',
          label: 'worker',
          status: 'working',
          slotId: 'runner-mobile-1',
          runId: 'run-active',
          target: { session: 'mm-1', window: '3', pane: '%42', target: 'mm-1:3.%42' },
        },
      ],
    } as Run,
  ])
    .get('runner-local')
    ?.get('mm-1');

  assert.equal(correlation?.workerTarget, 'mm-1:3.%42');
  assert.equal(correlation?.workerWindow, '3');
  assert.equal(correlation?.workerPaneId, '%42');
});

test('buildSessionCorrelation resolves the worker via the FLOW primary role, not the literal "primary"', () => {
  // Finding #3: real contexts carry the flow's primary role (`dev`/`fix-bug`/`review`), never the
  // literal string `'primary'`. Matching `'primary'` misses them → session-wide attribution.
  const pools: PoolConfig[] = [
    {
      machine: 'runner-local',
      project: 'example-mobile',
      platform: 'ios',
      os: 'darwin',
      host: 'localhost',
      sshUser: 'example',
      slots: [
        {
          id: 'runner-mobile-1',
          enabled: true,
          mode: 'dispatch',
          project: 'example-mobile',
          repo: '/repo',
          session: 'mm-1',
        },
      ],
    },
  ];
  const staleFleet = {
    ...fleet(),
    slots: [{ ...fleet().slots[0], lifecycle: 'ready' as const, currentRunId: null }],
  };

  const correlation = buildSessionCorrelation(pools, staleFleet, [
    {
      id: 'run-active',
      status: 'monitoring',
      slotId: 'runner-mobile-1',
      flowType: 'fix-bug',
      metrics: { runner: 'claude' },
      agentContexts: [
        {
          id: 'ctx-fix-bug',
          role: 'fix-bug',
          label: 'worker',
          status: 'working',
          slotId: 'runner-mobile-1',
          runId: 'run-active',
          target: { session: 'mm-1', window: '3', pane: '%42', target: 'mm-1:3.%42' },
        },
      ],
    } as Run,
  ])
    .get('runner-local')
    ?.get('mm-1');

  assert.equal(correlation?.workerTarget, 'mm-1:3.%42');
  assert.equal(correlation?.workerPaneId, '%42');
});

test('tmuxWorkerFromNodePane requires pane-id equality and does not match a sibling split pane by window', () => {
  // Finding #3: split panes share a window. When a pane id is recorded, a window-only match must
  // NOT attribute the worker to a sibling pane — require exact pane-id equality.
  const observedAt = 2_000_000_000_000;
  const stale = { hook: { label: 'hook Stop', observedAt: observedAt - 300_000 } };
  const correlation = {
    slotId: 'runner-mobile-1',
    runId: 'run-active',
    runner: 'claude',
    hookRunner: 'claude',
    workerWindow: '3',
    workerPaneId: '%42',
  };

  // Sibling pane: same window '3', DIFFERENT pane id → not the worker despite the window match.
  const siblingPane: NodeTmuxPane = {
    session: 'mm-1',
    window: '3',
    pane: '1',
    paneId: '%99',
    target: 'mm-1:3.%99',
    command: 'claude',
    signals: stale,
  };
  const sibling = tmuxWorkerFromNodePane({
    nodeId: 'runner-local',
    pane: siblingPane,
    observedAt,
    correlation,
  });
  assert.notEqual(sibling.status.attentionReason, 'observability-degraded');

  // The worker pane itself (matching pane id) DOES surface the degraded alert.
  const workerPane: NodeTmuxPane = {
    session: 'mm-1',
    window: '3',
    pane: '0',
    paneId: '%42',
    target: 'mm-1:3.%42',
    command: 'claude',
    signals: stale,
  };
  const worker = tmuxWorkerFromNodePane({
    nodeId: 'runner-local',
    pane: workerPane,
    observedAt,
    correlation,
  });
  assert.equal(worker.status.attentionReason, 'observability-degraded');
});

test('tmuxWorkerFromNodePane scopes observability-degraded to the worker pane only', () => {
  const observedAt = 2_000_000_000_000;
  const stale = { hook: { label: 'hook Stop', observedAt: observedAt - 300_000 } };
  const correlation = {
    slotId: 'runner-mobile-1',
    runId: 'run-active',
    runner: 'claude',
    hookRunner: 'claude',
    workerTarget: 'mm-1:3.%42',
    workerWindow: '3',
    workerPaneId: '%42',
  };

  // The worker pane (matching target) surfaces the degraded alert.
  const workerPane: NodeTmuxPane = {
    session: 'mm-1',
    window: '3',
    pane: '0',
    paneId: '%42',
    target: 'mm-1:3.%42',
    command: 'claude',
    signals: stale,
  };
  const worker = tmuxWorkerFromNodePane({
    nodeId: 'runner-local',
    pane: workerPane,
    observedAt,
    correlation,
  });
  assert.equal(worker.status.attentionReason, 'observability-degraded');

  // A shell/reviewer pane in the SAME session is NOT the worker → no false degraded alert.
  const shellPane: NodeTmuxPane = {
    session: 'mm-1',
    window: '1',
    pane: '0',
    paneId: '%9',
    target: 'mm-1:1.%9',
    command: 'zsh',
    signals: stale,
  };
  const shell = tmuxWorkerFromNodePane({
    nodeId: 'runner-local',
    pane: shellPane,
    observedAt,
    correlation,
  });
  assert.notEqual(shell.status.attentionReason, 'observability-degraded');
  assert.equal(shell.status.attentionReason, 'stale-signal');
});

test('tmuxWorkerFromNodePane preserves node tmux identity and optional correlation', () => {
  const pane: NodeTmuxPane = {
    session: 'omx-session',
    window: '0',
    windowName: 'worker',
    pane: '1',
    paneId: '%7',
    target: '%7',
    active: true,
    width: 100,
    height: 30,
    title: 'codex',
    cwd: '/repo',
    command: 'codex',
    pid: 123,
    branch: 'feature/mobile',
    lastChangedAt: 1779411210000,
  };

  assert.deepEqual(
    tmuxWorkerFromNodePane({
      nodeId: 'runner-local',
      pane,
      observedAt: 1779411227000,
      correlation: { slotId: 'runner-mobile-1', runId: 'run-1', familyId: 'family-1' },
    }),
    {
      ref: {
        nodeId: 'runner-local',
        session: 'omx-session',
        window: '0',
        windowName: 'worker',
        pane: '1',
        paneId: '%7',
        target: '%7',
      },
      title: 'codex',
      cwd: '/repo',
      command: 'codex',
      processRunnerIds: ['codex'],
      pid: 123,
      canEndSession: false,
      branch: 'feature/mobile',
      lastChangedAt: 1779411210000,
      width: 100,
      height: 30,
      active: true,
      linkedSlotId: 'runner-mobile-1',
      linkedRunId: 'run-1',
      linkedFamilyId: 'family-1',
      status: {
        label: 'codex in tmux',
        source: 'tmux',
        confidence: 'medium',
        observedAt: 1779411227000,
        state: 'active',
      },
    },
  );
});

test('tmuxWorkerFromNodePane lists only runners safe to identify from the pane command', () => {
  const worker = (command: string) =>
    tmuxWorkerFromNodePane({
      nodeId: 'runner-local',
      observedAt: 1779411227000,
      pane: { session: 'adhoc', window: '0', pane: '0', target: '%3', command },
    });

  assert.deepEqual(worker('claude.exe').processRunnerIds, ['claude']);
  assert.equal(worker('agent').processRunnerIds, undefined);
  assert.equal(worker('cursor-agent').processRunnerIds, undefined);
  assert.equal(worker('zsh').processRunnerIds, undefined);
});

test('tmuxWorkerFromNodePane names the linked runner only on the worker pane', () => {
  const correlation = {
    slotId: 'runner-mobile-1',
    runId: 'run-active',
    runner: 'claude',
    workerWindow: '3',
    workerPaneId: '%42',
  };
  const summary = (paneId: string, window: string) =>
    tmuxWorkerFromNodePane({
      nodeId: 'runner-local',
      observedAt: 2_000_000_000_000,
      correlation,
      pane: {
        session: 'mm-1',
        window,
        pane: '0',
        paneId,
        target: `mm-1:${window}.${paneId}`,
        command: 'zsh',
      },
    });

  const worker = summary('%42', '3');
  assert.deepEqual([worker.linkedRunId, worker.linkedRunner], ['run-active', 'claude']);
  // A shell window in the same session belongs to the run but not to its runner.
  const shell = summary('%43', '4');
  assert.deepEqual([shell.linkedRunId, shell.linkedRunner], ['run-active', undefined]);
});

test('a dispatched worker pane captured by dispatch names its linked runner', () => {
  // Dispatch captures `session:window.pane|window name|pane id`, so the %N lives in paneId and
  // pane holds the index.
  const target = parseCapturedAgentPaneTarget(
    'ff-1',
    ['ff-1:1.0', 'worker', '%42'].join(TMUX_FIELD_SEPARATOR),
  );
  const pools = [
    {
      machine: 'runner-local',
      host: 'localhost',
      slots: [{ id: 'ff-1', session: 'ff-1' }],
    },
  ] as unknown as PoolConfig[];
  const fleetStatus = {
    slots: [{ slot: 'ff-1', lifecycle: 'busy', currentRunId: 'run-1' }],
  } as unknown as FleetStatus;
  const correlation = buildSessionCorrelation(pools, fleetStatus, [
    {
      id: 'run-1',
      status: 'monitoring',
      slotId: 'ff-1',
      flowType: 'dev',
      metrics: { runner: 'claude' },
      agentContexts: [{ id: 'ctx-dev', role: 'dev', runId: 'run-1', target }],
    } as unknown as Run,
  ])
    .get('runner-local')
    ?.get('ff-1');
  assert.equal(correlation?.workerPaneId, '%42');

  const observedAt = 2_000_000_000_000;
  const stale = { hook: { label: 'hook Stop', observedAt: observedAt - 300_000 } };
  const summary = (paneId: string, pane: string) =>
    tmuxWorkerFromNodePane({
      nodeId: 'runner-local',
      observedAt,
      correlation,
      pane: {
        session: 'ff-1',
        window: '1',
        windowName: 'worker',
        pane,
        paneId,
        target: paneId,
        command: 'node',
        signals: stale,
      },
    });

  const worker = summary('%42', '0');
  assert.deepEqual([worker.linkedRunId, worker.linkedRunner], ['run-1', 'claude']);
  assert.equal(worker.status.attentionReason, 'observability-degraded');
  // A split sibling in the worker window keeps the run link but not the runner.
  const sibling = summary('%43', '1');
  assert.deepEqual([sibling.linkedRunId, sibling.linkedRunner], ['run-1', undefined]);
  assert.notEqual(sibling.status.attentionReason, 'observability-degraded');
});

test('only a located worker of a run past launch raises observability-degraded', () => {
  const observedAt = 2_000_000_000_000;
  const located = { session: 'mm-1', window: 'dev', pane: '0', paneId: '%42', target: 'mm-1:dev' };
  const pools: PoolConfig[] = [
    {
      machine: 'runner-local',
      project: 'example-app',
      platform: 'cli',
      os: 'darwin',
      host: 'localhost',
      sshUser: 'example',
      slots: [
        {
          id: 'mm-1',
          enabled: true,
          mode: 'dispatch',
          project: 'example-app',
          repo: '/repo',
          session: 'mm-1',
        },
      ],
    },
  ];
  const degradedPanes = (
    status: Run['status'],
    target: AgentContextTarget | undefined,
    signals?: NodeTmuxPane['signals'],
  ): string[] => {
    const run = {
      id: 'run-1',
      status,
      slotId: 'mm-1',
      flowType: 'dev',
      metrics: { runner: 'claude' },
      agentContexts: target ? [{ id: 'dev', role: 'dev', runId: 'run-1', target }] : [],
    } as Run;
    const correlation = buildSessionCorrelation(pools, { ...fleet(), slots: [] }, [run])
      .get('runner-local')
      ?.get('mm-1');
    assert.equal(correlation?.runner, 'claude');
    // Worker, a split beside it, a second window named `dev`, then the slot's shell and Metro panes.
    return [
      { window: '3', windowName: 'dev', pane: '0', paneId: '%42', command: 'node' },
      { window: '3', windowName: 'dev', pane: '1', paneId: '%43', command: 'zsh' },
      { window: '4', windowName: 'dev', pane: '0', paneId: '%44', command: 'node' },
      { window: '0', windowName: 'zsh', pane: '0', paneId: '%40', command: 'zsh' },
      { window: '1', windowName: 'metro', pane: '0', paneId: '%41', command: 'node' },
    ]
      .filter((pane) => {
        const { status: shown } = tmuxWorkerFromNodePane({
          nodeId: 'runner-local',
          observedAt,
          correlation,
          pane: {
            ...pane,
            session: 'mm-1',
            target: pane.paneId,
            signals,
          },
        });
        return shown.attentionReason === 'observability-degraded';
      })
      .map((pane) => pane.paneId);
  };
  const stale = { hook: { label: 'hook Stop', observedAt: observedAt - 300_000 } };

  const preWorker = [
    'created',
    'grading',
    'writing-task',
    'slot-finding',
    'preparing',
    'dispatching',
  ] as const;
  for (const status of preWorker) {
    assert.deepEqual(degradedPanes(status, undefined), [], `${status}, no worker yet`);
    assert.deepEqual(degradedPanes(status, located, stale), [], `${status}, earlier target`);
  }
  assert.deepEqual(degradedPanes('monitoring', undefined, stale), [], 'worker not located');
  assert.deepEqual(degradedPanes('monitoring', located), ['%42'], 'absent hook');
  assert.deepEqual(degradedPanes('monitoring', located, stale), ['%42'], 'stale hook');
  // Nudges record the window name and pane index, without a `%N` id.
  const nudged = { session: 'mm-1', window: 'dev', pane: '0', target: 'mm-1:3.0' };
  assert.deepEqual(degradedPanes('monitoring', nudged), ['%42'], 'nudged, absent hook');
  assert.deepEqual(degradedPanes('monitoring', nudged, stale), ['%42'], 'nudged, stale hook');
  // A named target cannot tell same-named windows apart; it still excludes splits and other windows.
  const named = { ...nudged, target: 'mm-1:dev.0' };
  assert.deepEqual(degradedPanes('monitoring', named), ['%42', '%44'], 'named target');
});

test('tmuxWorkerFromNodePane names no linked runner without an exact pane locator', () => {
  const observedAt = 2_000_000_000_000;
  const stale = { hook: { label: 'hook Stop', observedAt: observedAt - 300_000 } };
  const pane = (paneId: string, overrides: Partial<NodeTmuxPane> = {}): NodeTmuxPane => ({
    session: 'mm-1',
    window: '3',
    pane: '0',
    paneId,
    target: `mm-1:3.${paneId}`,
    command: 'zsh',
    signals: stale,
    ...overrides,
  });
  const summary = (correlation: Parameters<typeof tmuxWorkerFromNodePane>[0]['correlation']) =>
    tmuxWorkerFromNodePane({ nodeId: 'runner-local', observedAt, correlation, pane: pane('%43') });

  // Session-only correlation: no pane is known to be the worker.
  const sessionWide = summary({ runId: 'run-active', runner: 'claude' });
  assert.equal(sessionWide.linkedRunner, undefined);

  // A window or numeric pane index does not tell split siblings apart.
  const windowOnly = summary({
    runId: 'run-active',
    runner: 'claude',
    workerWindow: '3',
    workerPaneId: '0',
  });
  assert.equal(windowOnly.linkedRunner, undefined);

  // An exact worker target names the pane.
  const byTarget = tmuxWorkerFromNodePane({
    nodeId: 'runner-local',
    observedAt,
    correlation: { runId: 'run-active', runner: 'claude', workerTarget: 'mm-1:3.%42' },
    pane: pane('%42'),
  });
  assert.equal(byTarget.linkedRunner, 'claude');
});

test('reviewer sessions name no linked runner on the reviewer or sibling panes', () => {
  const run = {
    id: 'review-run',
    familyId: 'family',
    status: 'blocked',
    slotId: null,
    reviewWorkspace: { workspaceId: 'workspace', machine: 'runner-local' },
    agentContexts: [
      {
        id: 'review',
        runner: 'claude',
        // Review launches record only the session.
        target: { session: 'review-workspace', target: 'review-workspace' },
      },
    ],
  } as Run;
  const correlation = buildSessionCorrelation([], { slots: [] } as unknown as FleetStatus, [run])
    .get('runner-local')!
    .get('review-workspace');
  const summary = (paneId: string, command: string) =>
    tmuxWorkerFromNodePane({
      nodeId: 'runner-local',
      observedAt: Date.now(),
      correlation,
      pane: {
        session: 'review-workspace',
        window: '0',
        pane: paneId.slice(1),
        paneId,
        target: paneId,
        command,
      },
    });

  const reviewer = summary('%40', 'claude.exe');
  const sibling = summary('%41', 'zsh');
  assert.deepEqual([reviewer.linkedRunId, reviewer.linkedRunner], ['review-run', undefined]);
  assert.deepEqual([sibling.linkedRunId, sibling.linkedRunner], ['review-run', undefined]);
  // The runner owns the whole review session, so its dead hooks still surface without a locator.
  assert.equal(reviewer.status.attentionReason, 'observability-degraded');
  // Clients still identify the reviewer from its own process, and the shell stays generic.
  assert.deepEqual(reviewer.processRunnerIds, ['claude']);
  assert.equal(sibling.processRunnerIds, undefined);
});

test('active slot correlations prevent stable panes from being misclassified as stale', () => {
  const worker = tmuxWorkerFromNodePane({
    nodeId: 'runner-local',
    observedAt: 1779411527000,
    pane: {
      session: 'mm-1',
      window: '0',
      pane: '0',
      target: '%1',
      command: 'claude.exe',
      lastChangedAt: 1779411227000,
    },
    correlation: {
      slotId: 'runner-mobile-1',
      runId: 'run-1',
      familyId: 'family-1',
      activityHint: 'active',
    },
  });

  assert.equal(worker.status.state, 'active');
});

test('buildTmuxWorkerListFromSources returns healthy workers and degraded node rows', async () => {
  const { buildTmuxWorkerListFromSources } = await import('./tmux-workers.js');
  const pools: PoolConfig[] = [
    {
      machine: 'healthy',
      project: 'farm',
      platform: 'mac',
      os: 'darwin',
      host: 'healthy.local',
      sshUser: 'example',
      slots: [],
    },
    {
      machine: 'offline',
      project: 'farm',
      platform: 'mac',
      os: 'darwin',
      host: 'offline.local',
      sshUser: 'example',
      slots: [],
    },
    {
      machine: 'degraded',
      project: 'farm',
      platform: 'mac',
      os: 'darwin',
      host: 'degraded.local',
      sshUser: 'example',
      slots: [],
    },
  ];

  const result = await buildTmuxWorkerListFromSources({
    pools,
    fleet: { ...fleet(), slots: [] },
    nodeIds: ['healthy', 'offline', 'degraded'],
    connectedNodeIds: new Set(['healthy', 'degraded']),
    observedAt: 1779411227000,
    requestPanes: async (nodeId) => {
      if (nodeId === 'degraded') throw new Error('tmux failed');
      return [
        {
          session: `${nodeId}-session`,
          window: '0',
          pane: '0',
          target: `%${nodeId}`,
          command: 'zsh',
        },
      ];
    },
  });

  assert.equal(result.nodes.length, 3);
  assert.equal(result.workers.length, 1);
  assert.deepEqual(
    result.nodes.map((node) => ({
      nodeId: node.nodeId,
      connected: node.connected,
      ok: node.ok,
      error: node.error,
      summary: node.summary,
    })),
    [
      {
        nodeId: 'degraded',
        connected: true,
        ok: false,
        error: 'tmux failed',
        summary: { panes: 0, active: 0, waiting: 0, idle: 0, stale: 0, unknown: 0 },
      },
      {
        nodeId: 'healthy',
        connected: true,
        ok: true,
        error: undefined,
        summary: { panes: 1, active: 0, waiting: 0, idle: 0, stale: 0, unknown: 1 },
      },
      {
        nodeId: 'offline',
        connected: false,
        ok: false,
        error: 'node offline is not connected',
        summary: { panes: 0, active: 0, waiting: 0, idle: 0, stale: 0, unknown: 0 },
      },
    ],
  );
});

test('tmux worker inventory applies optional pool include and exclude filters', async () => {
  const { buildTmuxWorkerListFromSources } = await import('./tmux-workers.js');
  const pools: PoolConfig[] = [
    {
      machine: 'runner-local',
      project: 'farm',
      platform: 'mac',
      os: 'darwin',
      host: 'localhost',
      sshUser: 'example',
      tmuxWorkers: {
        include: [{ session: 'omx-*' }, { linkedSlotId: 'runner-local-keep-*' }],
        exclude: [{ cwd: '/Users/example/dev/example-app/*' }, { command: 'node' }],
      },
      slots: [
        {
          id: 'runner-local-keep-1',
          enabled: true,
          mode: 'dispatch',
          project: 'farm',
          repo: '/repo',
          session: 'keep-slot',
        },
      ],
    },
  ];

  const result = await buildTmuxWorkerListFromSources({
    pools,
    fleet: {
      ...fleet(),
      slots: [
        {
          ...fleet().slots[0],
          slot: 'runner-local-keep-1',
          machine: 'runner-local',
          currentRunId: null,
          currentFamilyId: null,
        },
      ],
    },
    nodeIds: ['runner-local'],
    connectedNodeIds: new Set(['runner-local']),
    observedAt: 1779411227000,
    requestPanes: async () => [
      {
        session: 'omx-task',
        window: '1',
        pane: '1',
        target: '%1',
        cwd: '/Users/example/dev/farmslot',
        command: 'bash',
      },
      {
        session: 'keep-slot',
        window: '1',
        pane: '1',
        target: '%2',
        cwd: '/Users/example/dev/farmslot',
        command: 'zsh',
      },
      {
        session: 'omx-example-app',
        window: '1',
        pane: '1',
        target: '%3',
        cwd: '/Users/example/dev/example-app/mobile',
        command: 'bash',
      },
      {
        session: 'omc-node',
        window: '1',
        pane: '1',
        target: '%4',
        cwd: '/Users/example/dev/farmslot',
        command: 'node',
      },
      {
        session: 'plain-shell',
        window: '1',
        pane: '1',
        target: '%5',
        cwd: '/Users/example/dev/farmslot',
        command: 'bash',
      },
    ],
  });

  assert.deepEqual(
    result.workers.map((worker) => worker.ref.target),
    ['%1', '%2'],
  );
  assert.equal(result.hiddenWorkers, 3);
  assert.equal(result.nodes[0]?.hiddenWorkers, 3);
});

test('tmux worker filter rules use AND within one rule and exclude wins', () => {
  const base = tmuxWorkerFromNodePane({
    nodeId: 'runner-local',
    observedAt: 1,
    pane: {
      session: 'omx-task',
      window: '1',
      pane: '1',
      target: '%1',
      cwd: '/repo',
      command: 'bash',
    },
    correlation: { slotId: 'runner-mobile-1' },
  });

  assert.equal(
    tmuxWorkerAllowedByConfig({ include: [{ session: 'omx-*', cwd: '/repo' }] }, base),
    true,
  );
  assert.equal(
    tmuxWorkerAllowedByConfig({ include: [{ session: 'omx-*', cwd: '/other' }] }, base),
    false,
  );
  assert.equal(
    tmuxWorkerAllowedByConfig(
      { include: [{ session: 'omx-*' }], exclude: [{ linkedSlotId: 'runner-mobile-*' }] },
      base,
    ),
    false,
  );
});

test('buildTmuxWorkerUpdateFromNodeSnapshot rejects malformed pane snapshots', async () => {
  const { buildTmuxWorkerUpdateFromNodeSnapshot } = await import('./tmux-workers.js');

  await assert.rejects(
    buildTmuxWorkerUpdateFromNodeSnapshot({
      machine: 'runner-local',
      panes: { panes: [] },
    }),
    /invalid panes payload/,
  );
});

test('tmuxWorkerStatusFromPane prefers fresh hook/statusline signals and marks stale signals', async () => {
  const { tmuxWorkerStatusFromPane } = await import('./tmux-workers.js');
  const observedAt = 1779411229000;

  assert.deepEqual(
    tmuxWorkerStatusFromPane(
      {
        session: 's',
        window: '0',
        pane: '0',
        target: '%1',
        command: 'zsh',
        signals: { hook: { label: 'hook Stop', observedAt: observedAt - 1_000 } },
      },
      observedAt,
    ),
    {
      label: 'hook Stop',
      source: 'hook',
      confidence: 'high',
      observedAt: observedAt - 1_000,
      state: 'idle',
      requiresAttention: true,
      attentionReason: 'idle',
    },
  );

  assert.deepEqual(
    tmuxWorkerStatusFromPane(
      {
        session: 's',
        window: '0',
        pane: '0',
        target: '%1',
        command: 'zsh',
        signals: { statusline: { label: 'busy · sonnet', observedAt: observedAt - 1_000 } },
      },
      observedAt,
    ),
    {
      label: 'busy · sonnet',
      source: 'statusline',
      confidence: 'high',
      observedAt: observedAt - 1_000,
      state: 'active',
    },
  );

  assert.deepEqual(
    tmuxWorkerStatusFromPane(
      {
        session: 's',
        window: '0',
        pane: '0',
        target: '%1',
        command: 'zsh',
        signals: { hook: { label: 'hook Stop', observedAt: observedAt - 300_000 } },
      },
      observedAt,
    ),
    {
      label: 'hook Stop',
      source: 'hook',
      confidence: 'low',
      observedAt: observedAt - 300_000,
      stale: true,
      state: 'stale',
      requiresAttention: true,
      attentionReason: 'stale-signal',
    },
  );

  assert.deepEqual(
    tmuxWorkerStatusFromPane(
      {
        session: 's',
        window: '0',
        pane: '0',
        target: '%1',
        command: 'zsh',
        signals: { taskFile: { label: 'task running', observedAt: observedAt - 300_000 } },
        lastChangedAt: observedAt - 1_000,
      },
      observedAt,
      'active',
    ),
    {
      label: 'task running',
      source: 'task-file',
      confidence: 'low',
      observedAt: observedAt - 300_000,
      stale: true,
      state: 'stale',
      requiresAttention: true,
      attentionReason: 'stale-signal',
    },
  );

  assert.deepEqual(
    tmuxWorkerStatusFromPane(
      {
        session: 's',
        window: '0',
        pane: '0',
        target: '%1',
        command: 'claude',
        signals: {
          process: {
            label: 'process active · cpu 6.4%',
            observedAt: observedAt - 1_000,
            active: true,
            cpuPct: 6.4,
            runningProcesses: 1,
          },
        },
        lastChangedAt: observedAt - 300_000,
      },
      observedAt,
    ),
    {
      label: 'process active · cpu 6.4%',
      source: 'tmux',
      confidence: 'medium',
      observedAt: observedAt - 1_000,
      state: 'active',
    },
  );

  assert.deepEqual(
    tmuxWorkerStatusFromPane(
      {
        session: 's',
        window: '0',
        pane: '0',
        target: '%1',
        command: 'zsh',
        lastChangedAt: observedAt - 300_000,
      },
      observedAt,
    ),
    {
      label: 'zsh in tmux',
      source: 'tmux',
      confidence: 'medium',
      observedAt,
      state: 'idle',
    },
  );
});

test('tmuxWorkerStatusFromPane surfaces observability-degraded for stale hooks on a retired runner', async () => {
  const { tmuxWorkerStatusFromPane } = await import('./tmux-workers.js');
  const observedAt = 2_000_000_000_000;
  const stalePane = {
    session: 's',
    window: '0',
    pane: '0',
    target: '%1',
    command: 'claude',
    signals: { hook: { label: 'hook Stop', observedAt: observedAt - 300_000 } },
  };

  // ADR-032 Phase 3: Claude is retired (hook-only), so a stale hook surfaces the liveness lapse
  // distinctly BEFORE a nudge is attempted.
  const degraded = tmuxWorkerStatusFromPane(stalePane, observedAt, undefined, 'claude');
  assert.equal(degraded.requiresAttention, true);
  assert.equal(degraded.attentionReason, 'observability-degraded');
  assert.equal(degraded.state, 'stale');

  // Without a runner the surface cannot scope per-runner → falls back to generic stale-signal.
  assert.equal(tmuxWorkerStatusFromPane(stalePane, observedAt).attentionReason, 'stale-signal');

  // A pane-only runner (grok) is never retired, so it is not mislabeled → generic stale-signal.
  assert.equal(
    tmuxWorkerStatusFromPane({ ...stalePane, command: 'grok' }, observedAt, undefined, 'grok')
      .attentionReason,
    'stale-signal',
  );
});

test('tmuxWorkerStatusFromPane degraded check is not masked by a fresh task-file signal on a retired runner', async () => {
  const { tmuxWorkerStatusFromPane } = await import('./tmux-workers.js');
  const observedAt = 2_000_000_000_000;
  // Stale hook, but a FRESH task-file signal that would otherwise win the branch order.
  const pane = {
    session: 's',
    window: '0',
    pane: '0',
    target: '%1',
    command: 'claude',
    signals: {
      hook: { label: 'hook Stop', observedAt: observedAt - 300_000 },
      taskFile: { label: 'task signal', observedAt: observedAt - 1_000 },
    },
  };

  // Non-retired runner (grok): the fresh task-file signal wins (pane path unchanged).
  const grok = tmuxWorkerStatusFromPane(
    { ...pane, command: 'grok' },
    observedAt,
    undefined,
    'grok',
  );
  assert.equal(grok.source, 'task-file');

  // Retired runner (claude): observability-degraded surfaces before the fresh task-file can mask it.
  const claude = tmuxWorkerStatusFromPane(pane, observedAt, undefined, 'claude');
  assert.equal(claude.attentionReason, 'observability-degraded');
});

test('tmuxWorkerStatusFromPane degraded check is not masked by a fresh statusline signal on a retired runner', async () => {
  const { tmuxWorkerStatusFromPane } = await import('./tmux-workers.js');
  const observedAt = 2_000_000_000_000;
  // Stale hook (dead hook pipeline), but a FRESH statusline that would otherwise win the branch
  // order and hide the absence (finding #2).
  const pane = {
    session: 's',
    window: '0',
    pane: '0',
    target: '%1',
    command: 'claude',
    signals: {
      hook: { label: 'hook Stop', observedAt: observedAt - 300_000 },
      statusline: { label: 'busy · sonnet', observedAt: observedAt - 1_000 },
    },
  };

  // Non-retired runner (grok): the fresh statusline wins (pane path unchanged).
  const grok = tmuxWorkerStatusFromPane(
    { ...pane, command: 'grok' },
    observedAt,
    undefined,
    'grok',
  );
  assert.equal(grok.source, 'statusline');

  // Retired runner (claude): hook-liveness is evaluated first, so observability-degraded surfaces
  // before the fresh statusline can mask the dead hook pipeline.
  const claude = tmuxWorkerStatusFromPane(pane, observedAt, undefined, 'claude');
  assert.equal(claude.attentionReason, 'observability-degraded');
});

test('tmuxWorkerStatusFromPane surfaces observability-degraded for entirely absent hooks on a retired runner', async () => {
  const { tmuxWorkerStatusFromPane } = await import('./tmux-workers.js');
  const observedAt = 2_000_000_000_000;
  // No hook/statusline signal at all — only a bare pane.
  const pane = {
    session: 's',
    window: '0',
    pane: '0',
    target: '%1',
    command: 'claude',
    signals: {},
  };

  const on = tmuxWorkerStatusFromPane(pane, observedAt, undefined, 'claude');
  assert.equal(on.attentionReason, 'observability-degraded');
  assert.equal(on.state, 'stale');
});

test('a numeric pane INDEX in the stored context falls back to window matching', () => {
  // Production agent contexts persist the pane INDEX ("0"), not a tmux %-id.
  // An index is incomparable to inventory paneIds and unstable across pane
  // churn: it must NOT become workerPaneId (which would make every real
  // worker pane fail the equality check and fall to session-wide smear).
  const pools: PoolConfig[] = [
    {
      machine: 'runner-local',
      host: 'localhost',
      slots: [{ slot: 'runner-mobile-1', project: 'metamask-mobile-farm', session: 'mm-1' }],
    } as unknown as PoolConfig,
  ];
  const fleetStatus = {
    generatedAt: new Date().toISOString(),
    slots: [
      {
        id: 'runner-mobile-1',
        lifecycle: 'busy' as const,
        currentRunId: 'run-active',
      },
    ],
  } as unknown as FleetStatus;

  const correlation = buildSessionCorrelation(pools, fleetStatus, [
    {
      id: 'run-active',
      status: 'monitoring',
      slotId: 'runner-mobile-1',
      flowType: 'dev',
      metrics: { runner: 'claude' },
      agentContexts: [
        {
          id: 'ctx-1',
          role: 'dev',
          label: 'worker',
          status: 'working',
          slotId: 'runner-mobile-1',
          runId: 'run-active',
          target: { session: 'mm-1', window: 'dev', pane: '0', target: 'mm-1:dev' },
        },
      ],
    } as unknown as Run,
  ])
    .get('runner-local')
    ?.get('mm-1');

  assert.equal(correlation?.workerWindow, 'dev');
  assert.equal(correlation?.workerPaneId, undefined);

  // Window match must attribute the real worker pane even though the node
  // inventory reports a %-id the context never stored.
  const observedAt = 2_000_000_000_000;
  const stale = { hook: { label: 'hook Stop', observedAt: observedAt - 300_000 } };
  const workerPane: NodeTmuxPane = {
    session: 'mm-1',
    window: 'dev',
    pane: '0',
    paneId: '%42',
    target: 'mm-1:dev.%42',
    command: 'claude',
    signals: stale,
  };
  const worker = tmuxWorkerFromNodePane({
    nodeId: 'runner-local',
    pane: workerPane,
    observedAt,
    correlation: {
      ...correlation,
      slotId: 'runner-mobile-1',
      runId: 'run-active',
      runner: 'claude',
    },
  });
  assert.equal(worker.status.attentionReason, 'observability-degraded');
});

test('worktree reviewer and shell sessions are managed without fabricating a slot', () => {
  const run = {
    id: 'review-run',
    familyId: 'family',
    status: 'blocked',
    slotId: null,
    reviewWorkspace: { workspaceId: 'workspace', machine: 'runner-local' },
    agentContexts: [
      {
        id: 'review',
        runner: 'cursor',
        target: { session: 'review-workspace', target: 'review-workspace' },
      },
    ],
  } as Run;
  const correlation = buildSessionCorrelation([], { slots: [] } as unknown as FleetStatus, [
    run,
  ]).get('runner-local')!;
  assert.equal(correlation.get('review-workspace')?.runId, run.id);
  assert.equal(correlation.get('review-shell-workspace')?.runId, run.id);
  const pane: NodeTmuxPane = {
    session: 'review-workspace',
    window: '0',
    pane: '0',
    paneId: '%42',
    target: 'review-workspace:0.0',
    pid: 123,
  };
  const worker = tmuxWorkerFromNodePane({
    nodeId: 'runner-local',
    pane,
    observedAt: Date.now(),
    correlation: correlation.get(pane.session),
  });
  assert.equal(worker.linkedSlotId, undefined);
  assert.equal(worker.linkedRunId, run.id);
  assert.equal(worker.canEndSession, false);
  assert.equal(
    tmuxWorkerFromNodePane({ nodeId: 'runner-local', pane, observedAt: Date.now() }).canEndSession,
    true,
  );
});

test('buildSessionCorrelation separates operator-waiting runs from manual slots and passive waits', () => {
  const pools: PoolConfig[] = [
    {
      machine: 'runner-local',
      project: 'example-app',
      platform: 'cli',
      os: 'darwin',
      host: 'localhost',
      sshUser: 'example',
      slots: [
        {
          id: 'slot-manual',
          enabled: true,
          mode: 'dispatch',
          project: 'example-app',
          repo: '/repo',
          session: 'slot-manual',
        },
        {
          id: 'slot-ci',
          enabled: true,
          mode: 'dispatch',
          project: 'example-app',
          repo: '/repo',
          session: 'slot-ci',
        },
        {
          id: 'slot-paused',
          enabled: true,
          mode: 'dispatch',
          project: 'example-app',
          repo: '/repo',
          session: 'slot-paused',
        },
        {
          id: 'slot-decision',
          enabled: true,
          mode: 'dispatch',
          project: 'example-app',
          repo: '/repo',
          session: 'slot-decision',
        },
      ],
    },
  ];
  const baseSlot = fleet().slots[0];
  const fleetStatus: FleetStatus = {
    ...fleet(),
    slots: [
      { ...baseSlot, slot: 'slot-manual', lifecycle: 'manual', currentRunId: 'run-manual' },
      { ...baseSlot, slot: 'slot-ci', lifecycle: 'ready', currentRunId: null },
      { ...baseSlot, slot: 'slot-paused', lifecycle: 'ready', currentRunId: null },
      { ...baseSlot, slot: 'slot-decision', lifecycle: 'ready', currentRunId: null },
    ],
  };
  const correlated = buildSessionCorrelation(pools, fleetStatus, [
    { id: 'run-ci', status: 'ci-watching', slotId: 'slot-ci' } as Run,
    { id: 'run-paused', status: 'paused', slotId: 'slot-paused' } as Run,
    { id: 'run-decision', status: 'needs-decision', slotId: 'slot-decision' } as Run,
  ]).get('runner-local');

  assert.equal(correlated?.get('slot-manual')?.activityHint, 'idle');
  assert.equal(correlated?.get('slot-ci')?.activityHint, 'idle');
  assert.equal(correlated?.get('slot-paused')?.activityHint, 'idle');
  assert.equal(correlated?.get('slot-decision')?.activityHint, 'waiting');
});

test('bare interactive shells do not inherit waiting state and sibling panes ignore worker activityHint', async () => {
  const { tmuxWorkerStatusFromPane } = await import('./tmux-workers.js');
  const observedAt = 2_000_000_000_000;

  for (const command of ['zsh', 'bash', 'sh', 'fish', '/bin/zsh', '-zsh']) {
    const idleShell = tmuxWorkerStatusFromPane(
      { session: 's', window: '0', pane: '0', target: '%1', command },
      observedAt,
      'waiting',
    );
    assert.equal(idleShell.state, 'idle', `${command} without recent change must stay idle`);

    const activeShell = tmuxWorkerStatusFromPane(
      {
        session: 's',
        window: '0',
        pane: '0',
        target: '%1',
        command,
        lastChangedAt: observedAt - 1_000,
      },
      observedAt,
      'waiting',
    );
    assert.equal(activeShell.state, 'active', `${command} with recent change stays active`);
  }

  // Non-shell agent command still respects waiting activityHint when no fresh signal exists.
  const waitingAgent = tmuxWorkerStatusFromPane(
    { session: 's', window: '0', pane: '0', target: '%2', command: 'codex' },
    observedAt,
    'waiting',
  );
  assert.equal(waitingAgent.state, 'waiting');

  // Fresh hook explicitly reporting waiting still surfaces waiting even if command is zsh.
  const hookWaiting = tmuxWorkerStatusFromPane(
    {
      session: 's',
      window: '0',
      pane: '0',
      target: '%3',
      command: 'zsh',
      signals: { hook: { event: 'input-needed', label: 'approval needed', observedAt } },
    },
    observedAt,
    'waiting',
  );
  assert.equal(hookWaiting.state, 'waiting');
  assert.equal(hookWaiting.attentionReason, 'waiting');

  // Sibling panes in a session with a located worker pane do not inherit waiting activityHint.
  const sibling = tmuxWorkerFromNodePane({
    nodeId: 'runner-local',
    observedAt,
    correlation: {
      slotId: 'slot-1',
      runId: 'run-1',
      activityHint: 'waiting',
      workerWindow: '0',
      workerPaneId: '%10',
    },
    pane: {
      session: 'slot-1',
      window: '1',
      pane: '1',
      paneId: '%11',
      target: 'slot-1:1.%11',
      command: 'node',
      lastChangedAt: observedAt - 600_000,
    },
  });
  assert.equal(sibling.status.state, 'idle');
});
