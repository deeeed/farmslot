import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

// Deferred shared-query port: force canonical completions after a slot-generation change.
type Deferred = { resolve: (value: unknown) => void; reject: (err: Error) => void };
const pending: Deferred[] = [];
mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      request: () => assert.fail('Branch views must use the shared workspace query port'),
    },
  },
});
mock.module('../../utils/reconnect.js', {
  namedExports: {
    isRecoveryEpochCurrent: () => true,
  },
});

// Shared-cache port: the test delivers each observed state the way the cache would.
interface ObservedState {
  status: 'loading' | 'ready' | 'stale' | 'error' | 'unsupported';
  data?: unknown;
  observedAt?: number;
  sourceObservation?: { status: string; observedAt?: number; error?: unknown };
  error?: { code: string; message: string };
}
class FakeQueryController {
  static all: FakeQueryController[] = [];
  state: ObservedState = { status: 'loading' };
  query?: { method: string; params: unknown };
  readonly queries: (string | undefined)[] = [];
  readonly belongsToWorkspace = true;
  constructor(
    _host: unknown,
    private readonly onChange?: (state: ObservedState) => void,
  ) {
    FakeQueryController.all.push(this);
  }
  setQuery(query?: { method: string; params: unknown }) {
    this.query = query;
    this.queries.push(query?.method);
  }
  publish(state: ObservedState) {
    this.state = state;
    this.onChange?.(state);
  }
}
mock.module('../shared/resource-query-controller.js', {
  namedExports: { ResourceQueryController: FakeQueryController },
});

const {
  clearSlotViewPR,
  detectSlotViewPR,
  handleSlotViewBranchDiffBaseChange,
  loadSlotViewBranchDiff,
  loadSlotViewBranchList,
} = await import('./slot-view-review-effects.js');
const { committedReviewBranchDiffRequest } = await import('./slot-view-branch-model.js');

class DeferredWorkspaceReads {
  version = 0;
  private adopt?: (value: unknown) => void;
  read<T>(_method: string, _params: unknown, apply: (value: T) => void): Promise<T> {
    this.adopt = (value) => apply(value as T);
    return new Promise((resolve, reject) => {
      pending.push({
        resolve: (value) => {
          this.adopt?.(value);
          resolve(value as T);
        },
        reject,
      });
    });
  }
  publish(value: unknown): void {
    this.adopt?.(value);
  }
  retries = 0;
  async retry(): Promise<void> {
    this.retries++;
  }
  drop(): void {}
}

interface FakeView {
  _workspaceReads: DeferredWorkspaceReads;
  slotId: string;
  _isLive: boolean;
  _recoveryEpoch: number;
  _branchDiffGeneration: number;
  _branchDiffBase: string;
  _branchDiffHead: string;
  _branchDiffFiles: unknown[];
  _branchDiffTestPatterns: readonly string[] | null;
  _branchDiffTotalAdd: number;
  _branchDiffTotalDel: number;
  _branchDiffLoading: boolean;
  _branchDiffError: string | null;
  _branchDiffBranches: string[];
  _liveGitData: { branch: string; headSha: string; ahead: number; behind: number; changes: [] };
  _liveDiffContents: Map<string, string>;
  _git: { branch: string } | null;
  _loadBranchList: () => void;
  _loadBranchDiff: () => void;
  branchDiffReloads: number;
}

function makeView(): FakeView {
  return {
    _workspaceReads: new DeferredWorkspaceReads(),
    slotId: 'slot-a',
    _isLive: true,
    _recoveryEpoch: 7,
    _branchDiffGeneration: 0,
    _branchDiffBase: 'main',
    _branchDiffHead: '',
    _branchDiffFiles: [],
    _branchDiffTestPatterns: null,
    _branchDiffTotalAdd: 0,
    _branchDiffTotalDel: 0,
    _branchDiffLoading: false,
    _branchDiffError: null,
    _branchDiffBranches: [],
    _liveGitData: { branch: 'feat/x', headSha: 'head-a', ahead: 1, behind: 0, changes: [] },
    _liveDiffContents: new Map(),
    _git: { branch: 'feat/x' },
    _loadBranchList: () => {},
    _loadBranchDiff() {
      this.branchDiffReloads += 1;
    },
    branchDiffReloads: 0,
  };
}

const asView = (view: FakeView) => view as any;

test('branch choices use the observed range and status without an independent request', async () => {
  const view = makeView();
  view._branchDiffBase = 'release/base';
  view._branchDiffHead = 'release/head';
  await loadSlotViewBranchList(asView(view));
  assert.deepEqual(view._branchDiffBranches, [
    'develop',
    'feat/x',
    'main',
    'release/base',
    'release/head',
  ]);
  assert.equal(pending.length, 0);
});

test('stale branch-diff failure after a slot switch does not surface an error or clear files', async () => {
  const view = makeView();
  view._branchDiffFiles = [{ path: 'kept.ts' }];
  const inFlight = loadSlotViewBranchDiff(asView(view));
  view._branchDiffGeneration += 1;
  pending.shift()?.reject(new Error('gateway restart'));
  await inFlight;
  assert.equal(view._branchDiffError, null);
  assert.deepEqual(view._branchDiffFiles, [{ path: 'kept.ts' }]);
});

test('stale canonical success after a slot switch cannot replace the current files', async () => {
  const view = makeView();
  view._branchDiffFiles = [{ path: 'current.ts' }];
  const inFlight = loadSlotViewBranchDiff(asView(view));
  view._branchDiffGeneration++;
  pending.shift()?.resolve({
    base: 'main',
    head: 'old-head',
    files: [{ path: 'old.ts' }],
    totalAdditions: 1,
    totalDeletions: 0,
  });
  await inFlight;
  assert.deepEqual(view._branchDiffFiles, [{ path: 'current.ts' }]);
});

test('current branch-diff completion writes files and clears the error', async () => {
  const view = makeView();
  view._branchDiffError = 'previous failure';
  const inFlight = loadSlotViewBranchDiff(asView(view));
  pending.shift()?.resolve({
    base: 'main',
    head: 'feat/x',
    files: [{ path: 'a.ts', status: 'M', additions: 1, deletions: 0, kind: 'code' }],
    totalAdditions: 1,
    totalDeletions: 0,
    testFilePatterns: ['*.test.*', '*.check.ts'],
  });
  await inFlight;
  assert.equal(view._branchDiffError, null);
  assert.equal(view._branchDiffFiles.length, 1);
  assert.deepEqual(view._branchDiffTestPatterns, ['*.test.*', '*.check.ts']);
  assert.equal(view._branchDiffLoading, false);
});

test('a later canonical branch snapshot updates the view without a manual reload', async () => {
  const view = makeView();
  const inFlight = loadSlotViewBranchDiff(asView(view));
  pending.shift()?.resolve({
    base: 'main',
    head: 'head-a',
    files: [{ path: 'a.ts', status: 'M', additions: 1, deletions: 0 }],
    totalAdditions: 1,
    totalDeletions: 0,
  });
  await inFlight;
  view._workspaceReads.publish({
    base: 'main',
    head: 'head-b',
    files: [{ path: 'b.ts', status: 'M', additions: 2, deletions: 1 }],
    totalAdditions: 2,
    totalDeletions: 1,
  });
  assert.equal(view._branchDiffHead, 'head-b');
  assert.deepEqual(view._branchDiffFiles, [
    { path: 'b.ts', status: 'M', additions: 2, deletions: 1 },
  ]);
  assert.equal(view._branchDiffTotalAdd, 2);
  assert.equal(view.branchDiffReloads, 0);
});

function slotPR(view: FakeView) {
  return [...FakeQueryController.all]
    .reverse()
    .find(
      (controller) =>
        controller.query?.method === 'pr.forSlot' &&
        (controller.query.params as { slotId: string }).slotId === view.slotId,
    )!;
}

function makePRView() {
  return Object.assign(makeView(), {
    _saveLayout: () => {},
    _prNumber: null as number | null,
    _prRepo: null as string | null,
    _prThreads: [] as unknown[],
    _prCurrentUser: '',
    _prCommentsLoading: false,
  });
}

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

test('recovery takes the diff base from a current PR answer, never a hydrated saved row', async () => {
  const view = makePRView();
  const recovering = detectSlotViewPR(asView(view));
  const forSlot = slotPR(view);
  // A return visit paints the saved row before the network read.
  forSlot.publish({
    status: 'stale',
    data: { pr: 7, repo: 'org/app', baseRef: 'develop' },
    observedAt: 1,
  });
  await turn();
  assert.equal(view._branchDiffBase, 'main', 'the saved base is not adopted');
  assert.equal(view._prNumber, 7);
  forSlot.publish({
    status: 'ready',
    data: { pr: 11, repo: 'org/app', baseRef: 'release' },
    observedAt: Date.now(),
  });
  await recovering;
  assert.equal(view._branchDiffBase, 'release');
  assert.equal(view._prNumber, 11);

  view._branchDiffBase = 'operator-choice';
  forSlot.publish({
    status: 'ready',
    data: { pr: 12, repo: 'org/app', baseRef: 'hotfix' },
    observedAt: Date.now(),
  });
  assert.equal(view._branchDiffBase, 'operator-choice', 'a later PR update keeps the chosen base');
  assert.equal(view._prNumber, 12);
});

test('a slot switch recovers the new slot base from its own current answer', async () => {
  const view = makePRView();
  view.slotId = 'slot-old';
  const first = detectSlotViewPR(asView(view));
  view.slotId = 'slot-new';
  view._branchDiffBase = 'main';
  const second = detectSlotViewPR(asView(view));
  const forSlot = slotPR(view);
  forSlot.publish({
    status: 'stale',
    data: { pr: 3, repo: 'org/app', baseRef: 'develop' },
    observedAt: 1,
  });
  await turn();
  assert.equal(view._branchDiffBase, 'main');
  // An uncovered network reply is still current for this recovery.
  forSlot.publish({
    status: 'stale',
    data: { pr: 4, repo: 'org/app', baseRef: 'release' },
    observedAt: Date.now(),
  });
  await Promise.all([first, second]);
  assert.equal(view._branchDiffBase, 'release');
  assert.equal(view._prNumber, 4);
});

// The cache's shapes: a hydrated row carries its saved observation's own error object; a failed
// read keeps the retained row and its older read time, and adds the read's error.
function hydratedRow(baseRef: string): ObservedState {
  return {
    status: 'stale',
    data: { pr: 7, repo: 'org/app', baseRef },
    observedAt: 1,
    sourceObservation: { status: 'ready', observedAt: 1 },
  };
}
const readFailure = { code: 'UPSTREAM_UNAVAILABLE', message: 'GitHub could not be read.' };

async function settles(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(() => {
    settled = true;
  });
  await turn();
  await turn();
  return settled;
}

test('a failed lookup after a hydrated row settles recovery on the default base', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const view = makePRView();
  view.slotId = 'slot-fail';
  const recovering = detectSlotViewPR(asView(view));
  const forSlot = slotPR(view);
  forSlot.publish(hydratedRow('develop'));
  assert.equal(await settles(recovering), false, 'a hydrated row alone does not settle recovery');
  forSlot.publish({ ...hydratedRow('develop'), error: readFailure });
  assert.equal(await settles(recovering), true, 'recovery continues so changed files load');
  assert.equal(view._branchDiffBase, 'main', 'the hydrated base is not adopted');
  assert.equal(view._prNumber, 7, 'retained PR data stays readable');
  assert.ok(
    warn.mock.calls.some((call) => (call.arguments as unknown[]).includes(readFailure.message)),
    'the lookup failure is reported',
  );

  const reloads = view.branchDiffReloads;
  forSlot.publish({
    status: 'ready',
    data: { pr: 11, repo: 'org/app', baseRef: 'release' },
    observedAt: Date.now(),
  });
  assert.equal(view._branchDiffBase, 'release', 'the first later success takes the base');
  assert.equal(view.branchDiffReloads, reloads + 1);
  forSlot.publish({
    status: 'ready',
    data: { pr: 11, repo: 'org/app', baseRef: 'hotfix' },
    observedAt: Date.now(),
  });
  assert.equal(view._branchDiffBase, 'release', 'only that first success corrects the base');
});

test('a base the operator picks after a failed lookup is kept', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const view = makePRView();
  view.slotId = 'slot-pick';
  const recovering = detectSlotViewPR(asView(view));
  const forSlot = slotPR(view);
  forSlot.publish({ status: 'error', error: readFailure });
  await recovering;
  handleSlotViewBranchDiffBaseChange(asView(view), 'operator-choice');
  const reloads = view.branchDiffReloads;
  forSlot.publish({
    status: 'ready',
    data: { pr: 11, repo: 'org/app', baseRef: 'release' },
    observedAt: Date.now(),
  });
  assert.equal(view._branchDiffBase, 'operator-choice');
  assert.equal(view.branchDiffReloads, reloads);
});

test('a lookup that failed before recovery started settles the next recovery at once', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const view = makePRView();
  view.slotId = 'slot-early';
  const first = detectSlotViewPR(asView(view));
  const forSlot = slotPR(view);
  forSlot.publish(hydratedRow('develop'));
  forSlot.publish({ ...hydratedRow('develop'), error: readFailure });
  await first;
  assert.equal(await settles(detectSlotViewPR(asView(view))), true);
  assert.equal(view._branchDiffBase, 'main');
});

/** Per-query subscriptions like WorkspaceReads: a later cache state re-applies until dropped. */
class KeyedWorkspaceReads {
  private subscriptions = new Map<
    string,
    { apply(value: unknown): void; settle(value: unknown): void; fail(error: Error): void }
  >();
  read<T>(_method: string, params: unknown, apply: (value: T) => void): Promise<T> {
    const key = JSON.stringify(params);
    this.subscriptions.get(key)?.fail(new Error('Workspace read superseded'));
    return new Promise<T>((resolve, reject) => {
      this.subscriptions.set(key, {
        apply: (value) => apply(value as T),
        settle: (value) => resolve(value as T),
        fail: reject,
      });
    });
  }
  drop(_method: string, params: Record<string, unknown>): void {
    const key = JSON.stringify(params);
    this.subscriptions.get(key)?.fail(new Error('Workspace read superseded'));
    this.subscriptions.delete(key);
  }
  subscribed(params: unknown): boolean {
    return this.subscriptions.has(JSON.stringify(params));
  }
  publish(params: unknown, value: unknown): void {
    const subscription = this.subscriptions.get(JSON.stringify(params));
    subscription?.apply(value);
    subscription?.settle(value);
  }
}

function diffResult(base: string, path: string) {
  return {
    base,
    head: 'feat/x',
    files: [{ path, status: 'M', additions: 1, deletions: 0 }],
    totalAdditions: 1,
    totalDeletions: 0,
  };
}

function diffView(slotId: string) {
  const reads = new KeyedWorkspaceReads();
  const view = Object.assign(makePRView(), { _workspaceReads: reads });
  view.slotId = slotId;
  view._loadBranchDiff = () => void loadSlotViewBranchDiff(asView(view));
  const request = (base: string) => committedReviewBranchDiffRequest(slotId, base);
  return { reads, view, request };
}

test('a corrected or chosen base retires the older diff read and its later publications', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { reads, view, request } = diffView('slot-diff');
  const recovering = detectSlotViewPR(asView(view));
  const forSlot = slotPR(view);
  forSlot.publish({ status: 'error', error: readFailure });
  await recovering;
  const fallback = loadSlotViewBranchDiff(asView(view));
  assert.ok(reads.subscribed(request('main')));

  forSlot.publish({
    status: 'ready',
    data: { pr: 11, repo: 'org/app', baseRef: 'release' },
    observedAt: Date.now(),
  });
  assert.equal(reads.subscribed(request('main')), false, 'the fallback read is retired');
  reads.publish(request('release'), diffResult('release', 'release.ts'));
  reads.publish(request('main'), diffResult('main', 'main.ts'));
  await fallback;
  reads.publish(request('main'), diffResult('main', 'main-again.ts'));
  await turn();
  assert.equal(view._branchDiffBase, 'release');
  assert.deepEqual(
    view._branchDiffFiles.map((file) => (file as { path: string }).path),
    ['release.ts'],
  );
  assert.equal(view._branchDiffError, null, 'the superseded read sets no error');
  assert.equal(view._branchDiffLoading, false);

  handleSlotViewBranchDiffBaseChange(asView(view), 'develop');
  assert.equal(reads.subscribed(request('release')), false);
  reads.publish(request('release'), diffResult('release', 'release-again.ts'));
  reads.publish(request('develop'), diffResult('develop', 'develop.ts'));
  await turn();
  assert.equal(view._branchDiffBase, 'develop');
  assert.deepEqual(
    view._branchDiffFiles.map((file) => (file as { path: string }).path),
    ['develop.ts'],
  );
});

test('the first diff load after a slot switch retires only the previous slot read', async () => {
  const { reads, view } = diffView('slot-one');
  void loadSlotViewBranchDiff(asView(view));
  view.slotId = 'slot-two';
  view._branchDiffGeneration += 1;
  const second = loadSlotViewBranchDiff(asView(view));
  assert.equal(reads.subscribed(committedReviewBranchDiffRequest('slot-one', 'main')), false);
  const own = committedReviewBranchDiffRequest('slot-two', 'main');
  assert.ok(reads.subscribed(own), 'the new slot keeps its own read');
  reads.publish(own, diffResult('main', 'two.ts'));
  await second;
  assert.deepEqual(
    view._branchDiffFiles.map((file) => (file as { path: string }).path),
    ['two.ts'],
  );
});

test('an unsupported PR lookup settles recovery without a failure or base correction', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const view = makePRView();
  view.slotId = 'slot-unsupported';
  const recovering = detectSlotViewPR(asView(view));
  const forSlot = slotPR(view);
  forSlot.publish({
    ...hydratedRow('develop'),
    status: 'unsupported',
    error: { code: 'RESOURCE_OBSERVATION_UNSUPPORTED', message: 'Not observable here.' },
  });
  assert.equal(await settles(recovering), true);
  assert.equal(view._branchDiffBase, 'main', 'retained data does not choose the base');
  assert.equal(warn.mock.callCount(), 0);
  const reloads = view.branchDiffReloads;
  forSlot.publish({
    status: 'ready',
    data: { pr: 11, repo: 'org/app', baseRef: 'release' },
    observedAt: Date.now(),
  });
  assert.equal(view._branchDiffBase, 'main');
  assert.equal(view.branchDiffReloads, reloads);
});

test('a poll of the same branch keeps its observed read and held files in place', async () => {
  const view = makeView();
  const first = loadSlotViewBranchDiff(asView(view));
  const repeated = loadSlotViewBranchDiff(asView(view));
  const readCount = pending.length;
  for (const read of pending.splice(0))
    read.resolve({
      base: 'main',
      head: 'feat/x',
      files: [{ path: 'held.ts' }],
      totalAdditions: 1,
      totalDeletions: 0,
    });
  await Promise.all([first, repeated]);
  assert.equal(readCount, 1, 'Only one read observes the same branch');
  const held = view._branchDiffFiles;
  await loadSlotViewBranchDiff(asView(view));
  assert.equal(pending.length, 0, 'A settled read stays subscribed');
  assert.equal(view._branchDiffLoading, false);
  assert.equal(view._branchDiffFiles, held);
  view._workspaceReads.publish({
    base: 'main',
    head: 'feat/y',
    files: [{ path: 'changed.ts' }],
    totalAdditions: 2,
    totalDeletions: 0,
  });
  assert.deepEqual(view._branchDiffFiles, [{ path: 'changed.ts' }]);
});

test('retrying a failed branch retries its existing observation', async () => {
  const view = makeView();
  const first = loadSlotViewBranchDiff(asView(view));
  pending.shift()?.reject(new Error('read failed'));
  await first;
  const retry = loadSlotViewBranchDiff(asView(view));
  for (const read of pending.splice(0))
    read.resolve({ base: 'main', head: 'feat/x', files: [], totalAdditions: 0, totalDeletions: 0 });
  await retry;
  assert.equal(view._workspaceReads.retries, 1);
  view._workspaceReads.publish({
    base: 'main',
    head: 'feat/x',
    files: [{ path: 'recovered.ts' }],
    totalAdditions: 1,
    totalDeletions: 0,
  });
  assert.equal(view._branchDiffError, null);
  assert.deepEqual(view._branchDiffFiles, [{ path: 'recovered.ts' }]);
});

test('a cleared workspace opens the same branch again', async () => {
  const view = makeView();
  const first = loadSlotViewBranchDiff(asView(view));
  pending
    .shift()
    ?.resolve({ base: 'main', head: 'feat/x', files: [], totalAdditions: 0, totalDeletions: 0 });
  await first;
  view._workspaceReads.version++;
  const reopened = loadSlotViewBranchDiff(asView(view));
  assert.equal(pending.length, 1);
  pending.shift()?.resolve({
    base: 'main',
    head: 'feat/y',
    files: [{ path: 'fresh.ts' }],
    totalAdditions: 1,
    totalDeletions: 0,
  });
  await reopened;
  assert.deepEqual(view._branchDiffFiles, [{ path: 'fresh.ts' }]);
});

test('expected read absence clears branch-diff loading without surfacing an error and loads branches on recovery', async () => {
  const { WorkspaceReadUnavailableError } = await import('../workspace/workspace-reads.js');
  const view = makeView();
  let branchLoads = 0;
  view._loadBranchList = () => {
    branchLoads++;
    view._branchDiffBranches = ['main', 'feat/x'];
  };
  const load = loadSlotViewBranchDiff(asView(view));
  pending
    .shift()
    ?.reject(new WorkspaceReadUnavailableError('Run no longer owns this slot workspace'));
  await load;
  assert.equal(view._branchDiffLoading, false);
  assert.equal(view._branchDiffError, null);
  assert.deepEqual(view._branchDiffFiles, []);
  assert.equal(branchLoads, 0);

  // First successful observation runs one-time branch-list setup.
  view._workspaceReads.publish({
    base: 'main',
    head: 'feat/x',
    files: [{ path: 'recovered.ts' }],
    totalAdditions: 1,
    totalDeletions: 0,
  });
  assert.equal(branchLoads, 1);
  assert.deepEqual(view._branchDiffFiles, [{ path: 'recovered.ts' }]);

  // Subsequent updates do not redundantly re-run one-time branch-list setup.
  view._workspaceReads.publish({
    base: 'main',
    head: 'feat/x',
    files: [{ path: 'recovered.ts' }, { path: 'second.ts' }],
    totalAdditions: 2,
    totalDeletions: 0,
  });
  assert.equal(branchLoads, 1);
});

test("returning to a slot looks its pull request up again after another slot's", async () => {
  const view = makeView();
  const looked = detectSlotViewPR(view as never);
  const forSlot = slotPR(view);
  forSlot.publish(hydratedRow('develop'));
  void looked;
  clearSlotViewPR(view as never);
  assert.deepEqual(forSlot.queries.at(-1), undefined, 'the same query later is a new one');
  void detectSlotViewPR(view as never);
  assert.deepEqual(forSlot.queries, ['pr.forSlot', undefined, 'pr.forSlot']);
});
