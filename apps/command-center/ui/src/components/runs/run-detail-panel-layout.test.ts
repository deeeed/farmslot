import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';

import { html, nothing } from 'lit';

import type {
  AcceptanceStatusLedger,
  AgentContext,
  ArtifactRef,
  FileTransferProgress,
  Run,
  RunDecision,
  RunStep,
} from '@farmslot/protocol';

import type { FileTransferUiEntry } from '../shared/file-transfer-progress-model.js';

let transferProgressListener: ((value: FileTransferProgress) => void) | undefined;
// The renderers reach the browser gateway client at import time.
mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      request: async () => ({}),
      subscribe: (_event: string, listener: (value: FileTransferProgress) => void) => {
        transferProgressListener = listener;
        return () => {
          transferProgressListener = undefined;
        };
      },
    },
  },
});
// The browser-only review history panel is not under test.
mock.module('./review-history-panel.js', { namedExports: {} });
const original = new Map(
  ['location', 'localStorage', 'history'].map((key) => [
    key,
    Object.getOwnPropertyDescriptor(globalThis, key),
  ]),
);
const memory = new Map<string, string>();
for (const [key, value] of Object.entries({
  location: new URL('http://localhost/#run/ce1c5583'),
  history: {
    state: null,
    pushState: (_data: unknown, _unused: string, url: string) => {
      globalThis.location.hash = url;
    },
    replaceState: (_data: unknown, _unused: string, url: string) => {
      globalThis.location.hash = url;
    },
  },
  localStorage: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => memory.set(key, value),
    removeItem: (key: string) => memory.delete(key),
  },
}))
  Object.defineProperty(globalThis, key, { configurable: true, value });
after(() => {
  for (const [key, descriptor] of original) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const { renderRunArtifactExplorer, renderRunDetailView, renderRunEvidence, renderRunGrade } =
  await import('./run-detail-renderers.js');
const { RunPipeline } = await import('./run-pipeline.js');
const { runDetailPanelOpen, toggleRunDetailPanel } = await import('./run-detail-panels.js');
const { LiveArtifactRefresh } = await import('./run-artifact-live-refresh.js');
const { rememberCollapsiblePanel } = await import('../shared/collapsible-panel.js');
const { litBinding, litText } = await import('../../testing/lit-text.js');

type RunDetailViewContext = Parameters<typeof renderRunDetailView>[0];

const artifacts: ArtifactRef[] = Array.from({ length: 12 }, (_, index) => ({
  path: `artifacts/review-${index + 1}.md`,
  purpose: 'review',
  sha256: `sha-${index}`,
}));

function agent(id: AgentContext['role']): AgentContext {
  return {
    id,
    role: id,
    label: id,
    status: 'working',
    slotId: 'macpro-mm-4',
    runId: 'ce1c5583',
    runner: 'claude',
    model: 'sonnet',
    runnerSessionId: `${id}-session`,
    target: { session: 'mm-4', window: id, pane: null, target: `mm-4:${id}` },
  };
}

// Run ce1c5583 in monitor, with review files the worker already wrote.
const run: Run = {
  id: 'ce1c5583',
  familyId: 'ce1c5583',
  lane: 'production',
  flowType: 'review-pr',
  mode: 'autonomous',
  status: 'monitoring',
  project: 'farmslot',
  ticketOrPr: 'PR-1774',
  slotId: 'macpro-mm-4',
  branch: 'feat/run-detail-live-artifacts',
  taskFile: '/tmp/ce1c5583/TASK.md',
  steps: (
    [
      ['find-slot', 'done'],
      ['write-task', 'done'],
      ['prepare', 'done'],
      ['dispatch', 'done'],
      ['monitor', 'running'],
      ['review', 'pending'],
      ['complete', 'pending'],
    ] as const
  ).map(([name, status]): RunStep => ({ name, status })),
  decisions: [],
  metrics: { nudgeCount: 0, runner: 'claude', model: 'sonnet' },
  agentContexts: [agent('review'), agent('primary')],
  grade: { difficulty: 'low', rationale: 'Small UI change', modelRecommendation: 'sonnet' },
  output: {
    capturedAt: '2026-11-02T20:00:00.000Z',
    workerFinished: false,
    artifactManifest: artifacts,
    manifestDigest: 'digest',
  },
  createdAt: '2026-11-02T19:00:00.000Z',
  updatedAt: '2026-11-02T20:00:00.000Z',
};

const ledger: AcceptanceStatusLedger = {
  schemaVersion: 1,
  criteria: [1, 2, 3, 4, 5].map((n) => ({
    id: `AC-${n}`,
    text: `Criterion ${n}`,
    verdict: n <= 3 ? 'proven' : 'missing',
    evidence: [],
    recipeNodes: [],
  })),
};

const marker = (name: string) => html`<div data-marker="${name}"></div>`;

function context(): RunDetailViewContext {
  return {
    embedded: true,
    run,
    prStatus: null,
    siblings: [],
    taskProgress: null,
    liveSpend: null,
    acceptanceStatus: ledger,
    acceptanceCriteria: null,
    acceptanceStatusError: null,
    acceptanceRowHeld: false,
    acceptanceEvidenceLinks: null,
    acceptanceEvidenceLinksError: null,
    acceptanceEvidenceHref: (path) => path,
    acceptanceEvidenceOpen: () => {},
    selectedStep: null,
    selectedStepProgress: null,
    _hydrating: false,
    standInRow: null,
    _bootstrapFailed: false,
    _connectionStale: false,
    _directRunRefreshing: false,
    _directRunRefreshFailed: false,
    _directRunUnavailable: false,
    _rescueInProgress: false,
    _pendingConfirm: null,
    linkedTriageAssessmentId: '',
    onTriageDecisionLink: () => {},
    _showTerminal: true,
    _terminalContextId: '',
    _terminalRole: '',
    _actionsBlocked: () => false,
    _publicationActions: {},
    _retryReviewPublication: async () => {},
    _rescueLinkage: () => {},
    _confirmForceComplete: () => {},
    _confirmLifecycleAction: () => {},
    _requestCopilotRunDiagnosis: () => {},
    _rereviewLatestHead: () => {},
    _rereviewInFlight: false,
    _buildRerunAlongsideHref: () => '',
    _slotBranchForRun: () => '',
    _slotHealthForRun: () => null,
    _cancelledRunSlot: null,
    _setRunLinkedTickets: () => {},
    _setRunTags: () => {},
    _renderInteractiveDevGate: () => nothing,
    _currentCiStatus: () => null,
    _shouldShowCiStatus: () => false,
    _renderCiStatus: () => nothing,
    _renderRunEvidence: () => marker('results'),
    _renderEvidenceOverlay: () => marker('lightbox'),
    _renderPosture: () => marker('posture'),
    postureSummary: 'Active',
    _renderArtifactExplorer: () => marker('explorer'),
    panelOpen: runDetailPanelOpen,
    togglePanel: toggleRunDetailPanel,
    _renderInteractivePackets: () => nothing,
    _renderAgentSessions: () => marker('sessions'),
    _onReplayStep: () => {},
    renderGateSection: () => nothing,
    renderGrade: () => marker('grade'),
    onStepSelect: () => {},
    onStepInspectorClose: () => {},
    toggleTerminal: () => {},
  };
}

function pipeline(): InstanceType<typeof RunPipeline> {
  const element = new RunPipeline();
  element.run = run;
  element.collapsiblePanels = true;
  element.acceptanceStatus = ledger;
  element.acceptanceRowHeld = false;
  element.taskProgress = {
    schema: { flowType: 'dev', title: 'Task', totalSteps: 2, phases: [] },
    phases: [],
    totalSteps: 2,
    completedSteps: 1,
    currentPhase: null,
    currentStep: 'Inspect',
  };
  return element;
}

function inOrder(text: string, needles: string[]): void {
  let from = -1;
  for (const needle of needles) {
    const at = text.indexOf(needle, from + 1);
    assert.ok(
      at > from,
      `${needle} comes after ${needles[needles.indexOf(needle) - 1] ?? 'start'}`,
    );
    from = at;
  }
}

test('run detail shows the header, canvas, live panels, terminal, then the reference panels', () => {
  const text = litText(renderRunDetailView(context()));
  inOrder(text, [
    'class="header"',
    '<run-pipeline',
    'slot="artifacts"',
    'data-panel="run-artifacts"',
    '</run-pipeline>',
    'data-panel="run-terminal"',
    'data-marker="results"',
    'data-panel="run-sessions"',
    'data-panel="run-posture"',
    'data-panel="run-grade"',
  ]);
});

test('inside the pipeline, the canvas comes first, then step progress, artifacts, criteria', () => {
  const text = litText(pipeline().render());
  inOrder(text, [
    'class="pipeline-svg"',
    'data-panel="run-step-progress"',
    'name="canvas-detail"',
    'name="artifacts"',
    'data-panel="run-acceptance"',
  ]);
  const outside = litText(Object.assign(pipeline(), { collapsiblePanels: false }).render());
  assert.doesNotMatch(outside, /data-panel=/, 'other surfaces keep the plain pipeline');
});

test('step progress and criteria open by default; artifacts, sessions, posture and grade do not', () => {
  const view = litText(renderRunDetailView(context()));
  assert.match(view, /data-panel="run-artifacts"\s+data-open="false"/);
  assert.match(view, /data-panel="run-sessions"\s+data-open="false"/);
  assert.match(view, /data-panel="run-posture"\s+data-open="false"/);
  assert.match(view, /data-panel="run-grade"\s+data-open="false"/);
  assert.match(
    view,
    /data-panel="run-terminal"\s+data-open="true"/,
    'the terminal keeps its state',
  );
  for (const body of ['explorer', 'sessions', 'posture', 'grade'])
    assert.doesNotMatch(view, new RegExp(`data-marker="${body}"`), `${body} is collapsed`);
  const inner = litText(pipeline().render());
  assert.match(inner, /data-panel="run-step-progress"\s+data-open="true"/);
  assert.match(inner, /data-panel="run-acceptance"\s+data-open="true"/);
  assert.match(inner, /data-testid="acceptance-panel"/);
});

test('a collapsed panel names what it holds on one line', () => {
  const view = litText(renderRunDetailView(context()));
  assert.match(view, />Artifacts<\/span[\s\S]*?>\(12\)<\/span/);
  assert.match(view, />Runner sessions<\/span[\s\S]*?>\(2\)<\/span/);
  assert.match(view, />Resource posture<\/span[\s\S]*?>\(Active\)<\/span/);
  assert.match(view, />Task estimate<\/span[\s\S]*?>\(low · sonnet\)<\/span/);
  const inner = litText(pipeline().render());
  assert.match(inner, />Acceptance criteria<\/span[\s\S]*?>\(5\/5 assessed · 3 proven\)<\/span/);
});

test("the viewer's URL choice restores across reloads", () => {
  location.hash = '#run/ce1c5583?panels=run-grade';
  assert.match(
    litText(renderRunDetailView(context())),
    /data-marker="grade"/,
    'a URL-selected grade shows on load',
  );
  toggleRunDetailPanel('run-artifacts');
  assert.match(location.hash, /run-artifacts/);
  const otherRun = litText(renderRunDetailView({ ...context(), run: { ...run, id: 'other-run' } }));
  assert.match(otherRun, /data-panel="run-artifacts"\s+data-open="true"/);
  assert.match(otherRun, /data-marker="explorer"/);
  toggleRunDetailPanel('run-step-progress');
  assert.match(decodeURIComponent(location.hash), /!run-step-progress/);
  assert.match(litText(pipeline().render()), /data-panel="run-step-progress"\s+data-open="false"/);
});

test('the explorer renders the mirrored files while a sync is still out', () => {
  let started = 0;
  const live = new LiveArtifactRefresh({
    refresh: () => {
      started++;
      return new Promise(() => {});
    },
    onError: () => {},
  });
  live.update({ runId: run.id, active: true, open: true, unavailable: false });
  assert.equal(started, 1, 'a sync is in flight');
  const explorer = renderRunArtifactExplorer(run, {
    artifactUrl: (artifact) => `/api/run-artifact?path=${artifact.path}`,
    onEvidenceArtifactClick: () => {},
    syncError: null,
  });
  const text = litText(explorer);
  assert.match(text, /<step-artifacts/);
  assert.doesNotMatch(text, /Syncing|Loading|spinner/i);
  const shown = litBinding(explorer, '.artifacts=');
  assert.ok(Array.isArray(shown));
  assert.deepEqual(
    shown.map((entry: { path: string }) => entry.path),
    artifacts.map((artifact) => artifact.path),
  );
  live.dispose();
});

test('a failed sync keeps the mirrored files and adds one note', () => {
  const text = litText(
    renderRunArtifactExplorer(run, {
      artifactUrl: () => '',
      onEvidenceArtifactClick: () => {},
      syncError: 'slot unreachable',
    }),
  );
  assert.match(text, /<step-artifacts/);
  assert.match(text, /Sync failed: slot unreachable\. Showing the last mirrored copy\./);
});

test('closing results never hides the artifact explorer lightbox', () => {
  const text = litText(
    renderRunDetailView({ ...context(), panelOpen: (id) => id !== 'run-results' }),
  );
  assert.doesNotMatch(text, /data-marker="results"/);
  assert.match(text, /data-marker="lightbox"/);
});

test('review and interactive actions remain available below the canvas', () => {
  const decision: RunDecision = {
    id: 'review-posting',
    type: 'engine_review_posting',
    title: 'Review output',
    description: '',
    actions: [],
    createdAt: run.createdAt,
  };
  const text = litText(
    renderRunDetailView({
      ...context(),
      run: { ...run, decisions: [decision] },
      renderGateSection: () => marker('review-gate'),
      _renderInteractiveDevGate: () => marker('interactive-gate'),
    }),
  );
  inOrder(text, [
    'class="header"',
    '<run-pipeline',
    'data-panel="run-results"',
    'data-marker="review-gate"',
    'data-marker="interactive-gate"',
  ]);
});

test('a selected canvas or hash-linked step stays visible while progress is collapsed', () => {
  rememberCollapsiblePanel('run-step-progress', false, true);
  for (const selected of ['monitor', 'pre-gate-publication-review-active']) {
    const element = pipeline();
    element.selectedStepName = selected;
    const text = litText(element.render());
    const progress = text.indexOf('data-panel="run-step-progress"');
    const closed = text.indexOf('</section>', progress);
    const inspector = text.indexOf('name="canvas-detail"');
    assert.ok(inspector > closed && inspector < text.indexOf('name="artifacts"'));
    assert.match(text, /data-panel="run-step-progress"\s+data-open="false"/);
  }
  assert.doesNotMatch(litText(pipeline().render()), /name="canvas-detail"/);
  rememberCollapsiblePanel('run-step-progress', true, true);
});

test('background transfer activity never inserts a row above the live panels', async () => {
  const element = pipeline();
  const afterCanvas = () => {
    const text = litText(element.render());
    return text.slice(text.lastIndexOf('</svg>') + 6);
  };
  const idle = afterCanvas();
  const transfer: FileTransferUiEntry = {
    transferId: 'mirror',
    runId: run.id,
    path: 'artifacts',
    phase: 'mirror',
    state: 'running',
    bytesTransferred: 0,
    totalBytes: 100,
    updatedAt: 0,
  };
  Reflect.set(element, 'transferProgress', transfer);
  assert.equal(afterCanvas(), idle);
  element.collapsiblePanels = false;
  assert.match(litText(element.render()), /class="pipeline-transfer-strip"/);
  const store = await import('../shared/file-transfer-progress-store.js');
  const release = store.retainFileTransferStore();
  try {
    const deadline = Date.now() + 1000;
    while (!transferProgressListener) {
      assert(Date.now() < deadline);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    transferProgressListener(transfer);
    const view = litText(renderRunDetailView({ ...context(), panelOpen: () => true }));
    inOrder(view, [
      'data-panel="run-grade"',
      'data-panel="run-transfers"',
      '<file-transfer-progress-banner',
    ]);
  } finally {
    store._resetFileTransferStoreForTests();
    release();
  }
});

test('empty progress and transfer panels stay absent, while a selected step still has its inspector', () => {
  const element = pipeline();
  element.taskProgress = undefined;
  const initial = litText(element.render());
  assert.doesNotMatch(initial, /data-panel="run-step-progress"/);
  assert.doesNotMatch(litText(renderRunDetailView(context())), /data-panel="run-transfers"/);
  element.selectedStepName = 'monitor';
  assert.match(litText(element.render()), /name="canvas-detail"/);
});

test('the task estimate names its purpose and recommended model', () => {
  const text = litText(renderRunDetailView(context()));
  assert.match(text, /Task estimate/);
  const estimate = litText(renderRunGrade(run.grade!));
  assert.match(estimate, /Task difficulty and suggested model, estimated before execution/);
  assert.match(estimate, /Suggested model: sonnet/);
});

test('waiting for the operator preserves an existing monitor checklist', () => {
  const element = pipeline();
  element.run = {
    ...run,
    waitingForOperator: {
      contextId: 'worker',
      attemptId: 'attempt',
      who: 'operator',
      reason: 'Confirm the next step',
      since: '2026-11-02T20:00:00Z',
    },
  };
  const waiting = litText(element.render());
  assert.match(waiting, /data-panel="run-step-progress"/);
  assert.match(waiting, /1\/2/);
  element.run = run;
  assert.match(litText(element.render()), /data-panel="run-step-progress"/);
});

test('waiting checklist summaries retain running-step and completion labels', () => {
  const element = pipeline();
  element.run = {
    ...run,
    waitingForOperator: {
      contextId: 'worker',
      attemptId: 'attempt',
      who: 'operator',
      reason: 'Confirm the next step',
      since: '2026-11-02T20:00:00Z',
    },
  };
  const progress = element.taskProgress!;
  for (const currentStep of [null, '  ']) {
    element.taskProgress = {
      ...progress,
      currentStep,
      phases: [
        {
          name: 'Review',
          completedSteps: 1,
          totalSteps: 2,
          steps: [{ index: 0, name: 'Inspect diff', status: 'running' }],
        },
      ],
    };
    assert.match(litText(element.render()), /1\/2 · Inspect diff/);
  }
  element.taskProgress = { ...progress, currentStep: null, completedSteps: 2, phases: [] };
  assert.match(litText(element.render()), /2\/2 · Checklist complete/);
});

test('the parent acceptance panel owns the only collapse header', () => {
  const inner = litText(pipeline().render());
  assert.equal((inner.match(/data-panel="run-acceptance"/g) ?? []).length, 1);
  assert.doesNotMatch(inner, /class="ac-summary"/);
  const plain = litText(Object.assign(pipeline(), { collapsiblePanels: false }).render());
  assert.match(plain, /class="ac-summary"/);
});

test('write-task shows registered criteria without an absent-task ledger failure or zero tally', () => {
  const element = pipeline();
  element.run = {
    ...run,
    taskFile: null,
    status: 'preparing',
    steps: [{ name: 'write-task', status: 'running' }],
  };
  element.acceptanceStatus = null;
  element.acceptanceCriteria = [
    { id: 'AC-1', text: 'Retained criteria from an unrelated previous read' },
  ];
  element.acceptanceStatusError = 'No task file exists';
  element.acceptanceRowHeld = true;
  const waiting = litText(element.render());
  assert.match(waiting, /Criteria will appear when the task is written/);
  assert.doesNotMatch(
    waiting,
    /0\/0|ledger unreadable|No task file exists|unrelated previous read/,
  );
  element.run = {
    ...element.run,
    acceptanceRegistration: {
      schemaVersion: 1,
      runId: run.id,
      revision: 1,
      intake: {
        provider: 'github',
        repository: 'example/app',
        prNumber: 1,
        headSha: 'a'.repeat(40),
        capturedAt: run.createdAt,
      },
      original: [{ id: 'AC-1', text: 'Registered for this task' }],
      derived: [],
      units: [],
    },
  };
  const registered = litText(element.render());
  assert.match(registered, /Registered for this task/);
  assert.doesNotMatch(registered, /0\/0|ledger unreadable|unrelated previous read/);
});

test('diagnostic-only evidence never claims a zero acceptance tally', () => {
  const element = pipeline();
  element.acceptanceStatus = { schemaVersion: 1, criteria: [] };
  element.acceptanceStatusError = 'Recorded task ledger is malformed';
  const text = litText(element.render());
  assert.doesNotMatch(text, /0\/0/);
  assert.match(text, /Recorded task ledger is malformed/);
});

test('static review header keeps the machine, workspace and checkout visible after cleanup', () => {
  const ctx = context();
  ctx.run = {
    ...run,
    slotId: null,
    agentContexts: [],
    reviewWorkspaceTarget: { machine: 'macpro' },
    reviewWorkspace: {
      machine: 'macpro',
      executionNodeId: 'macpro',
      workspaceId: 'workspace-retained',
      checkoutPath: '/review/source',
      taskPath: '/review/task',
      artifactPath: '/review/artifacts',
      cleanedAt: '2026-11-12T00:00:00Z',
    },
  };
  const text = litText(renderRunDetailView(ctx));
  assert.match(text, /Review workspace/);
  assert.match(text, /Workspace <code>workspace-retained/);
  assert.match(text, />\/review\/source<\/code/);
  assert.match(text, /cleaned/);
});

test('unallocated review header names the selected machine without claiming a worktree', () => {
  const ctx = context();
  ctx.run = {
    ...run,
    slotId: null,
    agentContexts: [],
    status: 'failed',
    reviewWorkspaceTarget: { machine: 'mini' },
  };
  const text = litText(renderRunDetailView(ctx));
  assert.match(text, /mini · No worktree allocated/);
  assert.doesNotMatch(text, /data-testid="review-checkout-path"/);
});

test('pipeline review header uses each reviewer retained placement', () => {
  const ctx = context();
  ctx.run = {
    ...run,
    agentContexts: [
      {
        ...agent('review'),
        executionLocation: { machine: 'mini', checkoutPath: '/original/checkout' },
      },
    ],
  };
  const text = litText(renderRunDetailView(ctx));
  assert.match(text, /Review execution/);
  assert.match(text, />\/original\/checkout<\/code/);
});

test('signal acknowledgement opens a checklist panel before the first progress read', () => {
  const element = pipeline();
  const acknowledgedAt = '2026-11-16T01:02:03Z';
  element.taskProgress = undefined;
  element.run = {
    ...run,
    activeTaskFile: run.taskFile ?? undefined,
    agentContexts: [
      {
        ...agent('primary'),
        taskFile: run.taskFile,
        signalAttemptId: 'acknowledged-attempt',
        attemptStartedAt: acknowledgedAt,
        lastSignalAt: acknowledgedAt,
      },
    ],
  };
  const text = element.render();
  assert.match(litText(text), /data-panel="run-step-progress"/);
  assert.equal(litBinding(text, '.acknowledgedAt='), acknowledgedAt);
  assert.equal(litBinding(text, '.showSubtasks='), true);
  element.run = {
    ...element.run,
    agentContexts: [
      { ...agent('primary'), taskFile: run.taskFile, attemptStartedAt: acknowledgedAt },
    ],
  };
  assert.doesNotMatch(litText(element.render()), /data-panel="run-step-progress"/);
});

test('detail forwards saved and failed progress observations through the pipeline to the strip', () => {
  for (const notice of [
    { kind: 'saved' as const, text: 'Saved progress' },
    { kind: 'error' as const, text: 'Could not read progress', detail: 'EACCES' },
  ]) {
    const ctx = { ...context(), taskProgressNotice: notice };
    const view = renderRunDetailView(ctx);
    assert.deepEqual(litBinding(view, '.taskProgressNotice='), notice);
    const element = new RunPipeline();
    element.run = run;
    element.collapsiblePanels = true;
    element.taskProgress = {
      schema: { flowType: 'proof', title: 'Parent', totalSteps: 1, phases: [] },
      phases: [],
      totalSteps: 1,
      completedSteps: 0,
      currentPhase: 'Parent',
      currentStep: 'Work',
    };
    element.taskProgressNotice = notice;
    const checklist = litBinding(element.render(), '.stale=');
    assert.equal(checklist, notice.kind === 'saved');
    assert.equal(
      litBinding(element.render(), '.error='),
      notice.kind === 'error' ? notice.text : undefined,
    );
  }
});

test('the run sidebar shows stale progress on the list row and the hydrated run', (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2026-11-02T20:21:00.000Z'));
  const stale: Run = {
    ...run,
    status: 'reconciling',
    steps: [
      {
        name: 'monitor',
        status: 'running',
        startedAt: '2026-11-02T19:00:00.000Z',
        lastProgressAt: '2026-11-02T20:00:00.000Z',
      },
    ],
  };
  const standIn = renderRunDetailView({
    ...context(),
    run: null,
    standInRow: stale,
    _hydrating: true,
  });
  const hydrated = renderRunDetailView({ ...context(), run: stale });
  for (const view of [standIn, hydrated])
    assert.match(litText(view), /Stale · no progress for 21m/);

  const gate = renderRunDetailView({ ...context(), run: { ...stale, status: 'human-gating' } });
  assert.doesNotMatch(litText(gate), /Stale · no progress/);
});

test('run detail shows receipt subtotal ahead of other metadata', () => {
  const ctx = context();
  ctx.run = {
    ...run,
    metrics: { ...run.metrics, costEstimate: 0.386113502 },
    sessionUsage: [
      {
        runner: 'pi',
        runnerSessionId: 'worker',
        role: 'fix-bug',
        source: 'runner-transcript',
        measuredAt: run.updatedAt,
        costUsd: 0.386113502,
      },
      {
        runner: 'pi',
        runnerSessionId: 'reviewer',
        role: 'review',
        source: 'runner-transcript',
        measuredAt: run.updatedAt,
        costUsd: 5.6972894,
      },
    ],
  };
  const view = litText(renderRunDetailView(ctx));
  assert.match(view, /Known subtotal.*\$6\.08.*2 of 2 priced.*class="meta"/s);
});

test('legacy review estimates respect the recorded cost scope', () => {
  const ctx = context();
  ctx.run = {
    ...run,
    flowType: 'review-pr',
    reviewMode: 'cold',
    metrics: { ...run.metrics, costEstimate: 4, sessionUsageScope: 'review-generation-delta' },
  };
  assert.match(litText(renderRunDetailView(ctx)), /No session receipts.*Review estimate.*\$4\.00/s);
  ctx.run = { ...ctx.run, reviewMode: 'warm' };
  assert.doesNotMatch(litText(renderRunDetailView(ctx)), /Review estimate/);
  ctx.run = {
    ...ctx.run,
    reviewMode: 'cold',
    metrics: { ...ctx.run.metrics, sessionUsageScope: 'review-chain-total' },
  };
  assert.doesNotMatch(litText(renderRunDetailView(ctx)), /Review estimate/);
});

test('an eval run names itself and its variant in the run detail header', () => {
  const evalText = litText(
    renderRunDetailView({ ...context(), run: { ...run, lane: 'comparison', variant: 'glm-c3b' } }),
  );
  inOrder(evalText, ['class="header"', '</h2>', 'EVAL · glm-c3b', 'status-badge']);
  assert.ok(!litText(renderRunDetailView(context())).includes('eval-run-badge'));
});

test('review chain displays per-generation +delta for warm runs and cumulative chain total', () => {
  const ctx = context();
  ctx.run = {
    ...run,
    id: 'gen-3',
    flowType: 'review-pr',
    repeatReviewContext: {
      version: 1,
      chainId: 'chain-1',
      generation: 3,
      priorRunId: 'gen-2',
      priorFamilyId: 'fam-2',
      repository: 'owner/repo',
      prNumber: 42,
      priorReviewedHeadSha: '3333333333333333333333333333333333333333',
      currentHeadSha: '4444444444444444444444444444444444444444',
      verdict: 'APPROVE',
      unresolvedFindings: [],
      artifactRefs: [],
      farmslotEvidenceRefs: [],
      mode: 'warm',
      validationDepth: 'static-code',
      session: {
        mode: 'warm',
        continuity: 'resumed',
        priorRunId: 'gen-2',
        priorSessionId: 'shared-pi-session',
        sessionId: 'shared-pi-session',
      },
      priorGenerations: [
        {
          chainId: 'chain-1',
          generation: 1,
          runId: 'gen-1',
          familyId: 'fam-1',
          repository: 'owner/repo',
          prNumber: 42,
          baseSha: '1111111111111111111111111111111111111111',
          headSha: '2222222222222222222222222222222222222222',
          mode: 'cold',
          validationDepth: 'static-code',
          verdict: 'REQUEST_CHANGES',
          unresolvedCount: 2,
          artifactRefs: [],
          runner: 'pi',
          model: 'fixture-model',
          durationMs: 600_000,
          costUsd: 1.38,
          chainTotalCostUsd: 1.38,
          createdAt: '2026-12-10T10:00:00Z',
        },
        {
          chainId: 'chain-1',
          generation: 2,
          runId: 'gen-2',
          familyId: 'fam-2',
          repository: 'owner/repo',
          prNumber: 42,
          baseSha: '2222222222222222222222222222222222222222',
          headSha: '3333333333333333333333333333333333333333',
          mode: 'warm',
          validationDepth: 'static-code',
          verdict: 'REQUEST_CHANGES',
          unresolvedCount: 1,
          artifactRefs: [],
          runner: 'pi',
          model: 'fixture-model',
          durationMs: 420_000,
          costUsd: 1.75,
          chainTotalCostUsd: 3.13,
          createdAt: '2026-12-10T11:00:00Z',
        },
      ],
      currentMetrics: {
        durationMs: 300_000,
        costUsd: 1.74,
        chainTotalCostUsd: 4.87,
      },
    },
  };
  const view = litText(renderRunDetailView(ctx));
  assert.match(view, /Review chain · 3 generation\(s\) · Total \$4\.87/);
  assert.match(view, /\$1\.38/);
  assert.match(view, /\+\$1\.75 \(\$3\.13 total\)/);
  assert.match(view, /\+\$1\.74 \(\$4\.87 total\)/);
});

test('blocked comparison and live runs render matching warning severity, clear next steps, and non-redundant badges', () => {
  const blockedComparison: Run = {
    ...run,
    id: '1cebc7d7',
    familyId: '1cebc7d7',
    lane: 'comparison',
    flowType: 'dev',
    completionPolicy: 'artifact-only',
    status: 'blocked',
    ticketOrPr: 'TSA-1789',
    error: 'Replay stopped because target chart fixture returned empty series.',
    steps: [
      { name: 'find-slot', status: 'done' },
      { name: 'dispatch', status: 'done' },
      { name: 'monitor', status: 'done' },
      { name: 'complete', status: 'skipped' },
    ],
    metrics: { nudgeCount: 0, runner: 'codex', model: 'gpt-6.2-sol', disposition: 'blocked' },
    output: {
      capturedAt: '2026-12-18T10:25:00.000Z',
      workerFinished: true,
      reportPath: 'artifacts/report.md',
      artifactManifest: [{ path: 'artifacts/report.md', purpose: 'report' }],
      manifestDigest: 'digest-1cebc7d7',
    },
  };

  const comparisonDetail = litText(
    renderRunDetailView({
      ...context(),
      run: blockedComparison,
      panelOpen: () => true,
      _renderRunEvidence: (target) =>
        renderRunEvidence(
          target,
          {
            evidenceLightboxItems: [],
            evidenceLightboxOpen: false,
            evidenceLightboxIndex: 0,
            artifactUrl: (artifact) => `/artifact/${artifact.path}`,
            onEvidenceArtifactClick: () => {},
            closeEvidenceLightbox: () => {},
            navigateEvidenceLightbox: () => {},
            replaceEvidenceLightbox: () => {},
          },
          false,
        ),
    }),
  );

  assert.match(comparisonDetail, /data-testid="run-status-badge"[^>]*>Blocked</);
  assert.doesNotMatch(comparisonDetail, /class="status-badge run-activity-label"/);
  assert.doesNotMatch(comparisonDetail, /data-testid="run-disposition-badge"/);
  assert.doesNotMatch(comparisonDetail, /blocked disposition/);
  assert.match(
    comparisonDetail,
    /data-testid="run-blocked-callout"[\s\S]*data-blocked-kind="?artifact-only"?[\s\S]*data-severity="?warn"?/,
  );
  assert.match(comparisonDetail, /class="evidence-card evidence-card-blocked"/);
  assert.match(comparisonDetail, /data-testid="run-results"[\s\S]*data-severity="?warn"?/);
  assert.match(comparisonDetail, /data-testid="run-results-blocked-reason"/);
  assert.match(comparisonDetail, /Replay evidence/);

  const liveBlocked: Run = {
    ...run,
    id: 'live-blocked-1',
    lane: 'production',
    flowType: 'dev',
    status: 'blocked',
    slotId: 'macpro-mmt-2',
    error: 'Missing staging credential on slot macpro-mmt-2.',
    output: undefined,
    steps: [
      { name: 'find-slot', status: 'done' },
      { name: 'dispatch', status: 'done' },
      {
        name: 'monitor',
        status: 'done',
        completedAt: '2026-12-18T10:20:00.000Z',
        outputs: { workerSignal: { status: 'blocked' } },
      },
      { name: 'review', status: 'skipped' },
    ],
    metrics: { nudgeCount: 0, runner: 'claude', model: 'opus', disposition: 'blocked' },
  };
  const liveDetail = litText(
    renderRunDetailView({
      ...context(),
      run: liveBlocked,
      panelOpen: () => true,
    }),
  );

  assert.match(liveDetail, /data-testid="run-status-badge"[^>]*>Blocked</);
  assert.doesNotMatch(liveDetail, /data-testid="run-disposition-badge"/);
  assert.match(
    liveDetail,
    /data-testid="run-blocked-callout"[\s\S]*data-blocked-kind="?live-retained"?[\s\S]*data-severity="?warn"?/,
  );
  assert.match(liveDetail, /Slot retained \(macpro-mmt-2\)/);
  assert.match(
    liveDetail,
    /class="error-box error-box-warn"[\s\S]*data-testid="run-error-box"[\s\S]*data-severity="?warn"?/,
  );
  assert.match(liveDetail, /<div class="error-box-heading">Blocked reason<\/div>/);
});
