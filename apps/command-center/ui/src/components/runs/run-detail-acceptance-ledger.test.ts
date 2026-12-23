import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mock, test } from 'node:test';

import { LitElement, type ReactiveControllerHost } from 'lit';

import type {
  RecipeRunArtifactGroup,
  RecordedEvidencePackageInput,
  RunDecision,
  RunRecipeRunsForRunResult,
  TaskProgressResult,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { installFakeGateway } from '../../testing/fake-gateway.js';
import type { ResourceQueryController } from '../shared/resource-query-controller.js';

import type { RunDetailState } from './run-detail-state.js';

interface AcceptanceView extends Pick<
  RunDetailState,
  'run' | 'mockData' | '_now' | 'acceptanceStatusError' | '_taskProgressLoading'
> {
  progressQuery: ResourceQueryController<TaskProgressResult>;
  _acceptProgressObservation(): void;
  willUpdate(changed: Map<string, unknown>): void;
}

// These renderers pull CSS and Monaco, which node cannot load.
mock.module('../diff-viewer/diff-review.js', { namedExports: {} });
mock.module('../diff-viewer/code-viewer.js', { namedExports: {} });
mock.module('../terminal/terminal-view.js', { namedExports: {} });

test('the acceptance panel names no superseded ledger read for the grace period', async (t) => {
  const fake = installFakeGateway(t);
  fake.resourceEpoch = 'ledger-epoch';
  // task.progress reads stay open until the test answers or refuses them.
  fake.responseForRequest = ({ method }) =>
    method === 'task.progress' ? undefined : { payload: {} };
  const { gateway } = await import('../../gateway-client.js');
  const { initState } = await import('../../state.js');
  const { disposeResourceCache } = await import('../../resource-cache.js');
  const { ResourceQueryController } = await import('../shared/resource-query-controller.js');
  const { acceptanceLedgerRead } = await import('./run-detail-model.js');
  const { RunDetail } = await import('./run-detail.js');
  assert.ok(RunDetail.prototype instanceof LitElement);
  // Use the component's real methods without connecting a DOM or its other queries.
  const view = Object.create(RunDetail.prototype) as AcceptanceView;
  Object.assign(view, { requestUpdate() {}, mockData: false });
  fake.beforeRestore = async () => {
    gateway.disconnect();
    await disposeResourceCache();
  };
  const flush = async () => {
    for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  initState();
  await gateway.setAuthCredentials({ token: 'test-secret' });
  gateway.connect();
  await flush();
  const host: ReactiveControllerHost = {
    addController() {},
    removeController() {},
    requestUpdate() {},
    updateComplete: Promise.resolve(true),
  };
  const progress = new ResourceQueryController<TaskProgressResult>(host);
  progress.setQuery(
    resourceQuery<TaskProgressResult>('task.progress', { slotId: 'slot-1', runId: 'run-1' }),
  );
  Object.defineProperty(view, 'progressQuery', { value: progress });
  Object.defineProperty(view, 'recipeQuery', {
    value: new ResourceQueryController<RunRecipeRunsForRunResult>(host),
  });
  progress.hostConnected();
  await flush();
  const socket = fake.sockets.at(-1)!;
  const lastRead = () => socket.sent.filter(({ method }) => method === 'task.progress').at(-1)!;
  const superseded = {
    code: 'RESOURCE_OBSERVATION_CHANGED',
    message: 'The file observation changed during this read.',
  };

  // A panel that does not belong to this workspace waits.
  assert.deepEqual(acceptanceLedgerRead(undefined), { error: null, pending: true });

  // Nothing held: the panel keeps waiting for the queued reread, and names it after the grace.
  socket.failure(lastRead().id, superseded);
  await flush();
  const since = progress.failingSince;
  assert.ok(since !== undefined);
  view._now = since;
  view._acceptProgressObservation();
  assert.equal(view.acceptanceStatusError, null);
  // willUpdate must adopt the timer even without a new query observation.
  view.run = {
    id: 'run-1',
    familyId: 'family-1',
    lane: 'production',
    flowType: 'fix-bug',
    status: 'monitoring',
    project: 'farmslot-farm',
    ticketOrPr: '1779',
    taskFile: 'task.md',
    slotId: 'slot-1',
    branch: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, runner: 'scripted', model: 'scripted' },
    createdAt: '2026-11-02T00:00:00.000Z',
    updatedAt: '2026-11-02T00:00:00.000Z',
  };
  view._taskProgressLoading = true;
  view._now = since + 59_999;
  view.willUpdate(new Map([['_now', since]]));
  assert.equal(view.acceptanceStatusError, null);
  assert.equal(view._taskProgressLoading, true);
  view._now = since + 60_000;
  view.willUpdate(new Map([['_now', since + 59_999]]));
  assert.equal(view.acceptanceStatusError, 'not read yet');
  assert.equal(view._taskProgressLoading, false);
  assert.deepEqual(acceptanceLedgerRead(progress, since), { error: null, pending: true });
  assert.deepEqual(acceptanceLedgerRead(progress, since + 59_999), {
    error: null,
    pending: true,
  });
  assert.deepEqual(acceptanceLedgerRead(progress, since + 60_000), {
    error: 'not read yet',
    pending: false,
  });

  // A missing watch is neutral in every phase; actual read failures stay visible.
  const workerRun = view.run;
  assert.ok(workerRun);
  const noWatch = {
    code: 'RESOURCE_OBSERVATION_UNSUPPORTED',
    message: 'The requested progress source has no active verified watch.',
  };
  view.run = { ...workerRun, status: 'preparing', steps: [{ name: 'prepare', status: 'running' }] };
  void progress.retry();
  await flush();
  socket.failure(lastRead().id, noWatch);
  await flush();
  view._acceptProgressObservation();
  assert.equal(view.acceptanceStatusError, null);
  assert.equal(view._taskProgressLoading, true);
  for (const status of [
    'created',
    'slot-finding',
    'grading',
    'writing-task',
    'dispatching',
    'monitoring',
    'reviewing',
    'fixing',
    'human-gating',
    'ci-watching',
    'done',
    'failed',
    'cancelled',
  ] as const) {
    view.run = { ...workerRun, status };
    view._acceptProgressObservation();
    assert.equal(view.acceptanceStatusError, null, status);
  }
  view.run = { ...workerRun, status: 'preparing' };
  void progress.retry();
  await flush();
  socket.failure(lastRead().id, {
    code: 'RESOURCE_OBSERVATION_FAILED',
    message: 'Ledger read failed: EACCES',
  });
  await flush();
  view._acceptProgressObservation();
  assert.equal(view.acceptanceStatusError, 'Ledger read failed: EACCES');
  view.run = {
    ...workerRun,
    status: 'dispatching',
    steps: [{ name: 'dispatch', status: 'running' }],
  };
  void progress.retry();
  await flush();
  socket.failure(lastRead().id, noWatch);
  await flush();
  view._acceptProgressObservation();
  assert.equal(view.acceptanceStatusError, null);
  view.run = workerRun;

  // Held data: a superseded reread names nothing, and the ledger's own error still shows.
  void progress.retry();
  await flush();
  socket.response(
    lastRead().id,
    { slotId: 'slot-1', markdown: '', acceptanceStatusError: 'invalid acceptance-status.json' },
    {
      epoch: fake.resourceEpoch,
      dependencies: (['progress', 'run', 'artifacts'] as const).map((family) => ({
        key: { family, runId: 'run-1' },
        revision: 0,
      })),
    },
  );
  await flush();
  assert.equal(progress.state.status, 'ready');
  void progress.retry();
  await flush();
  socket.failure(lastRead().id, superseded);
  await flush();
  assert.equal(progress.state.status, 'stale');
  view._now = Date.now();
  view._acceptProgressObservation();
  assert.equal(view.acceptanceStatusError, 'invalid acceptance-status.json');
  assert.deepEqual(acceptanceLedgerRead(progress), {
    error: 'invalid acceptance-status.json',
    pending: false,
  });

  // Any other failure is named at once.
  void progress.retry();
  await flush();
  socket.failure(lastRead().id, { code: 'TIMEOUT', message: 'Request task.progress timed out' });
  await flush();
  view._acceptProgressObservation();
  assert.equal(view.acceptanceStatusError, 'Request task.progress timed out');
  assert.deepEqual(acceptanceLedgerRead(progress), {
    error: 'Request task.progress timed out',
    pending: false,
  });
  // Missing observation must not hide a retained ledger parse failure.
  view.run = { ...workerRun, status: 'preparing' };
  void progress.retry();
  await flush();
  socket.failure(lastRead().id, noWatch);
  await flush();
  view._acceptProgressObservation();
  assert.equal(view.acceptanceStatusError, 'invalid acceptance-status.json');
  progress.hostDisconnected();
});

test('publication gate review links do not rebind Run Detail to a foreign recipe', async (t) => {
  installFakeGateway(t);
  location.hash = '#run/run-1?review=AC-1&reviewRecipe=other';
  const { RunDetail } = await import('./run-detail.js');
  type RecipeObservation = ResourceQueryController<RunRecipeRunsForRunResult>['state'];
  const current: RecipeRunArtifactGroup = {
    id: 'current-artifacts',
    recipeRunId: 'current-attempt',
    label: 'Current attempt',
    groupKind: 'current-artifacts',
    promoted: false,
    status: 'pass',
    source: 'recipe-run-live',
    artifactRoot: null,
    artifactManifest: null,
    recipeJson: null,
    recipeQualityArtifact: null,
    qualityReport: null,
    workerLearnings: null,
    isStale: false,
    selectionReason: 'latest-run',
  };
  const state: RecipeObservation = {
    status: 'ready',
    data: {
      recipeRuns: [
        current,
        { ...current, id: 'other', recipeRunId: 'another-attempt', groupKind: 'live-run' },
      ],
      selectedRecipeRunId: current.id,
    },
  };
  interface RecipeView {
    _acceptRecipeObservation(state: RecipeObservation): void;
    _evidenceGroupId: string | null;
  }
  const binds: string[] = [];
  const decision: RunDecision = {
    id: 'gate',
    type: 'engine_human_gate',
    title: 'Ready',
    description: '',
    createdAt: '2026-01-01',
    actions: [],
    payload: {
      kind: 'ready',
      prNumber: null,
      repo: null,
      workerReport: '',
      branch: 'fixture',
      diffStat: { files: 0, additions: 0, deletions: 0 },
    },
  };
  function accept(status: 'blocked' | 'cancelled' | 'monitoring', decisions: RunDecision[]) {
    binds.length = 0;
    const view = Object.assign(Object.create(RunDetail.prototype), {
      requestUpdate() {},
      run: { id: 'run-1', status, decisions },
      recipeQuery: { belongsToWorkspace: true, state },
      _recipeRequestedId: '',
      _linkRecipeOverride: '',
      _selectedRecipeRunId: '',
      _pendingRecipeRunSelectionId: '',
      _bindRecipeRuns() {
        binds.push(this._recipeRequestedId);
      },
    }) as RecipeView;
    view._acceptRecipeObservation(state);
    return view._evidenceGroupId;
  }

  assert.equal(accept('blocked', [decision]), 'current-artifacts');
  assert.deepEqual(binds, []);
  const saved: RunDecision = { ...decision, resolvedAt: '2026-01-02' };
  assert.equal(accept('cancelled', [saved]), 'current-artifacts');
  assert.deepEqual(binds, []);
  accept('monitoring', []);
  assert.deepEqual(binds, ['other']);
});

test('an output review keeps the attempt its read served instead of the baseline listed first', async (t) => {
  installFakeGateway(t);
  location.hash = '#run/run-1';
  const { RunDetail } = await import('./run-detail.js');
  const { input }: { input: RecordedEvidencePackageInput } = JSON.parse(
    readFileSync(
      new URL(
        '../../../../../../packages/recipe-runner/test/fixtures/visual-review-package.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  const baseline: RecipeRunArtifactGroup = {
    id: 'baseline',
    recipeRunId: 'baseline-attempt',
    label: 'Baseline',
    groupKind: 'current-artifacts',
    promoted: false,
    status: 'fail',
    source: 'recipe-run-artifacts',
    artifactRoot: null,
    artifactManifest: null,
    recipeJson: null,
    recipeQualityArtifact: null,
    qualityReport: null,
    workerLearnings: null,
    isStale: false,
    selectionReason: 'latest-run',
  };
  const latest = { ...baseline, id: 'latest', recipeRunId: 'latest-attempt', promoted: true };
  const served = { ...baseline, id: 'served', recipeRunId: input.claims!.recipeRunId };
  const decision: RunDecision = {
    id: 'output',
    type: 'engine_output_review',
    title: 'Review run output',
    description: '',
    createdAt: '2026-01-01',
    actions: [],
    payload: { kind: 'output-review', manifestDigest: 'digest', reportPath: 'artifacts/report.md' },
  };
  const accept = (
    recipeRuns: RecipeRunArtifactGroup[],
    evidence: RecordedEvidencePackageInput | undefined,
    picked = '',
  ) => {
    const binds: string[] = [];
    const state: ResourceQueryController<RunRecipeRunsForRunResult>['state'] = {
      status: 'ready',
      data: {
        recipeRuns,
        // A decision read never names a selection.
        selectedRecipeRunId: null,
        recordedEvidence: {
          contractVersion: 1,
          artifactPrefix: 'artifacts/run/',
          errors: [],
          input: evidence,
        },
      },
    };
    const view = Object.assign(Object.create(RunDetail.prototype), {
      requestUpdate() {},
      run: { id: 'run-1', status: 'reviewing', decisions: [decision] },
      recipeQuery: { belongsToWorkspace: true, state },
      _recipeRequestedId: picked,
      _linkRecipeOverride: '',
      _selectedRecipeRunId: picked,
      _pendingRecipeRunSelectionId: '',
      _bindRecipeRuns() {
        binds.push(this._recipeRequestedId);
      },
    });
    view._acceptRecipeObservation(state);
    return { binds, selected: view._selectedRecipeRunId, groupId: view._evidenceGroupId };
  };

  // Asking again for any other attempt would replace the package the reviewer must judge.
  assert.deepEqual(accept([baseline, latest, served], input), {
    binds: [],
    selected: 'served',
    groupId: null,
  });
  // A package too old to name its execution falls to the attempt the pointer names.
  assert.deepEqual(accept([baseline, latest], undefined), {
    binds: [],
    selected: 'latest',
    groupId: null,
  });
  // The reviewer's own pick of the baseline stands once served.
  assert.deepEqual(accept([baseline, latest], undefined, 'baseline'), {
    binds: [],
    selected: 'baseline',
    groupId: null,
  });
});

test('an attempt nobody asked for gives way to the one a later read serves', async (t) => {
  installFakeGateway(t);
  location.hash = '#run/run-1';
  const { RunDetail } = await import('./run-detail.js');
  const group = (id: string, promoted: boolean): RecipeRunArtifactGroup => ({
    id,
    recipeRunId: `${id}-attempt`,
    label: id,
    groupKind: 'latest-valid',
    promoted,
    status: 'pass',
    source: 'recipe-run-artifacts',
    artifactRoot: null,
    artifactManifest: null,
    recipeJson: null,
    recipeQualityArtifact: null,
    qualityReport: null,
    workerLearnings: null,
    isStale: false,
    selectionReason: 'latest-run',
  });
  const binds: string[] = [];
  const view = Object.assign(Object.create(RunDetail.prototype), {
    requestUpdate() {},
    run: { id: 'run-1', status: 'monitoring', decisions: [] },
    recipeQuery: { belongsToWorkspace: true },
    _recipeRequestedId: '',
    _linkRecipeOverride: '',
    _selectedRecipeRunId: '',
    _pendingRecipeRunSelectionId: '',
    _bindRecipeRuns() {
      binds.push(this._recipeRequestedId);
    },
  });
  const observe = (recipeRuns: RecipeRunArtifactGroup[], selectedRecipeRunId: string) => {
    view._acceptRecipeObservation({ status: 'ready', data: { recipeRuns, selectedRecipeRunId } });
    return view._selectedRecipeRunId;
  };
  const both = [group('baseline', false), group('latest', true)];
  assert.equal(observe([group('baseline', true)], 'baseline'), 'baseline');
  assert.equal(observe(both, 'latest'), 'latest');
  assert.deepEqual(binds, []);

  view._recipeRequestedId = 'baseline';
  assert.equal(observe(both, 'baseline'), 'baseline', 'an attempt someone asked for stays');
  assert.deepEqual(binds, []);
});
