import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import {
  type GitBranchDiffFile,
  Methods,
  type ReadyGatePayload,
  type Run,
  type RunDecision,
} from '@farmslot/protocol';
import { CriterionDraftModel, ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import type { VerifiedText } from '../../held-content.js';
import { FakeControllerHost } from '../../testing/fake-controller-host.js';
import { DiffTestFilterController } from '../shared/diff-test-filter-controller.js';

// Gateway stub: branch diffs per slot, and a file diff that names its slot so a
// stale diff from another run is visible in the assertion.
const branchFiles: Record<string, GitBranchDiffFile[]> = {};
const fileDiffRequests: string[] = [];
let branchDiffReply: (() => Promise<{ files: GitBranchDiffFile[] }>) | undefined;
let fileDiffReply: ((path?: string) => Promise<{ diff: string }>) | undefined;
// Decision submission: the reply to run.resolveDecision, its requested window, and the run a
// later run.get reads.
let refreshReply: () => Promise<unknown> = async () => ({});
let resolveReply: () => Promise<unknown> = async () => ({});
const resolveWindows: unknown[] = [];
let gatewayDecision: { id: string; resolvedAt?: string; resolvedAction?: string } = { id: 'gate' };
let runReadable = true;
let queryReady = true;
let connection = 1;
mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      connectionState: 'connected',
      connectionEpoch: 1,
      onConnectionChange: () => () => undefined,
      request: async (
        method: string,
        params: { slotId: string; path?: string },
        window?: unknown,
      ) => {
        if (method === Methods.RUN_REFRESH_PUBLISH_PACKAGE) return refreshReply();
        if (method === Methods.RUN_RESOLVE_DECISION) {
          resolveWindows.push(window);
          return resolveReply();
        }
        if (method === Methods.RUN_GET) assert.fail('The shared observation owns run reads');
        assert.fail(`The shared workspace observation owns ${method} reads (${params.slotId})`);
      },
    },
  },
});

// The import graph reads `location` at module load (global filters).
Object.defineProperty(globalThis, 'location', {
  configurable: true,
  value: new URL('http://localhost/'),
});
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: { location: new URL('http://localhost/#runs') },
});
mock.module('../../utils/reconnect.js', {
  namedExports: {
    currentRecoveryEpoch: () => 1,
    isRecoveryEpochCurrent: (epoch: number) => epoch === 1,
    waitForRecoveryHydration: async () => true,
  },
});

const { ReadyWorkspaceActionPresenter } = await import('./ready-workspace-action-presenter.js');
const { DECISION_RESOLVE_TIMEOUT_MS, GatewayRequestTimeoutError } =
  await import('../../gateway-request-timeout.js');

type Presenter = InstanceType<typeof ReadyWorkspaceActionPresenter>;

// The presenter is a LitElement; build it from the prototype so no DOM or
// render cycle is needed, and keep reactive setters and the hash write inert.
function makePresenter(fields: Partial<Presenter> = {}): Presenter {
  const view = Object.create(ReadyWorkspaceActionPresenter.prototype) as Presenter;
  Object.assign(view, {
    _criterionDrafts: new CriterionDraftModel({ getItem: () => null, setItem: () => undefined }),
    requestUpdate: () => undefined,
    _syncViewStateToHash: () => undefined,
    slotId: 'slot-a',
    _recoveryEpoch: 1,
    _diffFiles: [],
    _selectedFile: '',
    _fileDiff: '',
    _fileDiffLoading: false,
    ...fields,
  });
  Object.defineProperty(view, '_usesMockData', { value: false });
  Object.assign(view, {
    _reads: {
      async read<T>(
        method: string,
        params: { slotId: string; path?: string },
        apply: (value: T) => void,
      ) {
        let value: unknown;
        if (method === Methods.GIT_BRANCH_DIFF)
          value = branchDiffReply
            ? await branchDiffReply()
            : { files: branchFiles[params.slotId] ?? [] };
        else {
          fileDiffRequests.push(`${params.slotId}:${params.path}`);
          value = fileDiffReply
            ? await fileDiffReply(params.path)
            : { diff: `diff from ${params.slotId}` };
        }
        apply(value as T);
        return value as T;
      },
      releaseMethods: () => undefined,
      clear: () => undefined,
    },
    _queries: {
      get decision() {
        return view.decision;
      },
      get ready() {
        return queryReady;
      },
      requireDecision() {
        if (!queryReady) throw new Error('Wait for a current read before acting.');
        return view.decision;
      },
      run: {
        belongsToWorkspace: true,
        get ready() {
          return runReadable;
        },
        get state() {
          return { data: { run: view.run } };
        },
        retry: async () =>
          runReadable
            ? { status: 'ready', data: { run: { decisions: [gatewayDecision] } } }
            : { status: 'error' },
      },
      capture() {
        const owner = JSON.stringify([view.runId, view.slotId, view.decision?.id]);
        const currentConnection = connection;
        const ownsView = () =>
          owner === JSON.stringify([view.runId, view.slotId, view.decision?.id]);
        return { ownsView, current: () => ownsView() && currentConnection === connection };
      },
    },
  });
  // Field initializers do not run on a prototype-built view; wire the filter
  // the way the presenter does.
  Object.assign(view, {
    _testFilter: new DiffTestFilterController(new FakeControllerHost(), {
      patterns: () => view._diffTestPatterns,
      onChange: () => view._onHideTestsChanged(),
    }),
  });
  return view;
}

/** What the preference subscription does on a flip. */
function setHideTests(view: Presenter, hide: boolean): void {
  view._testFilter.hideTests = hide;
  view._onHideTestsChanged();
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const testFile = { path: 'src/gate.test.ts', status: 'M', additions: 3, deletions: 0 } as const;
const codeFile = { path: 'src/gate.ts', status: 'M', additions: 2, deletions: 1 } as const;

function packageDecision(packageHash: string): RunDecision {
  return {
    ...gateDecision(),
    payload: {
      kind: 'ready',
      branch: 'proof',
      repo: null,
      prNumber: null,
      diffStat: { files: 1, additions: 2, deletions: 1 },
      workerReport: '',
      prPackage: {
        id: 'package',
        packageHash,
        artifactPath: 'package.json',
        branch: 'proof',
        draftTitle: 'Proof',
        draftBody: '',
        diffStat: { files: 1, additions: 2, deletions: 1 },
        reviewArtifactIds: [],
        gatePolicy: { owner: 'human', publishAuthority: 'human', reason: 'Test' },
        publicationTarget: 'draft',
        publicationStatus: 'not_published',
        createdAt: '2026-10-27T07:00:00Z',
      },
    },
  };
}

async function waitForPendingRead(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!ready()) {
    assert(Date.now() < deadline, 'the controlled source read did not start');
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

test('a package revision replaces an in-flight branch read and finishes recovery', async (t) => {
  let finish!: (value: { files: GitBranchDiffFile[] }) => void;
  branchDiffReply = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  t.after(() => {
    branchDiffReply = undefined;
  });
  const view = makePresenter({ decision: packageDecision('old'), _activeTab: 'diff' });
  view.updated(new Map());
  view._initialized = true;
  view._recoveryPhase = 'rehydrating';
  const old = view._loadBranchDiff();
  await waitForPendingRead(() => Boolean(finish));
  branchDiffReply = async () => ({ files: [codeFile] });
  view.decision = packageDecision('new');
  view.updated(new Map([['decision', undefined]]));
  await flush();
  finish({ files: [testFile] });
  await old;
  assert.deepEqual(view._diffFiles, [codeFile]);
  assert.equal(view._diffLoading, false);
  assert.equal(view._recoveryPhase, 'live');
});

test('a package revision replaces a pending body without admitting its stale reply', async (t) => {
  let finish!: (value: { diff: string }) => void;
  fileDiffReply = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  t.after(() => {
    fileDiffReply = undefined;
  });
  branchFiles['slot-a'] = [codeFile];
  const view = makePresenter({ decision: packageDecision('old'), _activeTab: 'diff' });
  view.updated(new Map());
  view._initialized = true;
  const old = view._selectFile(codeFile.path);
  await waitForPendingRead(() => Boolean(finish));
  fileDiffReply = async () => ({ diff: 'current package body' });
  view.decision = packageDecision('new');
  view.updated(new Map([['decision', undefined]]));
  await flush();
  finish({ diff: 'stale package body' });
  await old;
  assert.equal(view._fileDiff, 'current package body');
  assert.equal(view._fileDiffLoading, false);
  assert.equal(view._diffLoading, false);
});

test('a slow file reply cannot replace the file selected afterward', async (t) => {
  let finish!: (value: { diff: string }) => void;
  fileDiffReply = (path) =>
    path === 'old.ts'
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve({ diff: 'new file diff' });
  t.after(() => {
    fileDiffReply = undefined;
  });
  const view = makePresenter();
  const old = view._selectFile('old.ts');
  await waitForPendingRead(() => Boolean(finish));
  await view._selectFile('new.ts');
  finish({ diff: 'wrong old diff' });
  await old;
  assert.equal(view._selectedFile, 'new.ts');
  assert.equal(view._fileDiff, 'new file diff');
  assert.equal(view._fileDiffLoading, false);
});

test('a file failure stays local and the actual selection can retry', async (t) => {
  fileDiffReply = async () => {
    throw new Error('Source busy');
  };
  t.after(() => {
    fileDiffReply = undefined;
  });
  const view = makePresenter({ _recoveryPhase: 'live' });
  await view._selectFile('gate.ts');
  assert.equal(view._fileDiffError, 'Source busy');
  assert.equal(view._recoveryPhase, 'live');
  fileDiffReply = async () => ({ diff: 'retried content' });
  await view._selectFile('gate.ts');
  assert.equal(view._fileDiff, 'retried content');
  assert.equal(view._fileDiffError, '');
});

test('opening Evidence leaves source browsing idle and does not cover the gate', async () => {
  const view = makePresenter({ _activeTab: 'evidence' });
  view._loadBranchDiff = async () => assert.fail('Diff has not been opened');
  await view._beginRecovery();
  assert.equal(view._recoveryPhase, 'live');
  assert.equal(view._isRecovering, false);
});

test('opening Diff requests its file list after hydration', async () => {
  const view = makePresenter({ _activeTab: 'diff' });
  const epochs: number[] = [];
  view._loadBranchDiff = async (epoch) => {
    epochs.push(epoch ?? 0);
  };
  await view._beginRecovery();
  assert.deepEqual(epochs, [1]);
});

test('a retained resolved gate can load Diff on the current connection', async () => {
  branchFiles['slot-a'] = [codeFile];
  const view = makePresenter({ _recoveryEpoch: 0 });
  await view._loadBranchDiff();
  await flush();
  assert.deepEqual(view._diffFiles, [codeFile]);
  assert.equal(view._fileDiff, 'diff from slot-a');
});

test('hiding tests hands a selected test file to the first visible file', () => {
  const selected: string[] = [];
  const view = makePresenter({
    _diffFiles: [testFile, codeFile],
    _selectedFile: testFile.path,
    _fileDiff: 'test diff',
  });
  view._selectFile = async (path: string) => {
    selected.push(path);
  };

  setHideTests(view, true);
  assert.deepEqual(selected, [codeFile.path]);
});

test('hiding tests when only tests changed drops the open test file and its diff', () => {
  const view = makePresenter({
    _diffFiles: [testFile],
    _selectedFile: testFile.path,
    _fileDiff: 'test diff',
  });
  view._selectFile = async () => {
    assert.fail('nothing is listed, so nothing is selected');
  };

  setHideTests(view, true);
  assert.equal(view._selectedFile, '');
  assert.equal(view._fileDiff, '');
});

test('a pref flip keeps a loaded visible selection and refetches one without a diff', () => {
  const selected: string[] = [];
  const view = makePresenter({
    _diffFiles: [testFile, codeFile],
    _selectedFile: codeFile.path,
    _fileDiff: 'code diff',
  });
  view._selectFile = async (path: string) => {
    selected.push(path);
  };

  setHideTests(view, true);
  assert.deepEqual(selected, []);

  view._fileDiff = '';
  setHideTests(view, false);
  assert.deepEqual(selected, [codeFile.path]);
});

test('showing tests after a hidden reload fetches the new run diff for the same path', async () => {
  branchFiles['slot-a'] = [testFile];
  branchFiles['slot-b'] = [testFile];
  fileDiffRequests.length = 0;
  const view = makePresenter();

  await view._loadBranchDiff(1);
  await flush();
  assert.equal(view._fileDiff, 'diff from slot-a');

  setHideTests(view, true);
  view.slotId = 'slot-b';
  await view._loadBranchDiff(1);
  await flush();
  assert.equal(view._selectedFile, '', 'nothing visible: the previous selection is dropped');
  assert.equal(view._fileDiff, '');

  setHideTests(view, false);
  await flush();
  assert.equal(view._selectedFile, testFile.path);
  assert.equal(view._fileDiff, 'diff from slot-b');
  assert.deepEqual(fileDiffRequests, [`slot-a:${testFile.path}`, `slot-b:${testFile.path}`]);
});

// TAT-4145 bda11b1a gate 5bc9ef11: the approval took longer than 15 s to validate, the gateway
// applied it at 05:47:32Z, and the person was told it failed.
function gateDecision(id = 'gate'): RunDecision {
  return {
    id,
    type: 'engine_human_gate',
    title: 'Gate',
    description: '',
    actions: [],
    createdAt: '2026-10-20T05:40:28.065Z',
  };
}
function submittingPresenter(): Presenter {
  runReadable = true;
  queryReady = true;
  return makePresenter({ runId: 'run-a', decision: gateDecision(), _recoveryPhase: 'live' });
}

test('a stored gate cannot submit a decision or open review while the current read is pending', async () => {
  const view = submittingPresenter();
  view.actionsBlocked = true;
  view._acting = false;
  view._reviewModalOpen = false;
  const sentBefore = resolveWindows.length;
  view._confirmAction('hold');
  view._openReviewRequestModal();
  await view._resolve('hold');
  assert.equal(resolveWindows.length, sentBefore);
  assert.equal(view._acting, false);
  assert.equal(view._reviewModalOpen, false);
});
const timedOut = async (): Promise<never> => {
  throw new GatewayRequestTimeoutError('Request run.resolveDecision timed out after 600000ms');
};

test('review setup stays open while submitting and after a retained-session refusal', async () => {
  let reply!: () => void;
  resolveReply = () => new Promise((resolve) => (reply = () => resolve({})));
  const view = submittingPresenter();
  Object.assign(view, {
    _reviewModalOpen: true,
    _reviewPicker: new ReviewDispatchViewModel({ context: { allowedActions: ['request-review'] } }),
  });
  const submitting = view._submitReviewRequest();
  assert.equal(view._reviewModalOpen, true);
  reply();
  await submitting;
  assert.equal(view._reviewModalOpen, false);

  resolveReply = async () => {
    throw new Error('Retained session cannot be resumed');
  };
  gatewayDecision = { id: 'gate' };
  Object.assign(view, { _acting: false, _reviewModalOpen: true });
  await view._submitReviewRequest();
  assert.equal(view._reviewModalOpen, true);
  assert.match(view._actionMessage, /Retained session cannot be resumed/);
});

test('a decision waits for the gateway answer over a long window', async () => {
  resolveReply = async () => ({});
  resolveWindows.length = 0;
  await submittingPresenter()._resolve('hold');
  assert.deepEqual(resolveWindows, [DECISION_RESOLVE_TIMEOUT_MS]);
  assert.ok(DECISION_RESOLVE_TIMEOUT_MS >= 120_000);
});

test('a decision the gateway applied though its reply timed out reads as submitted', async () => {
  resolveReply = timedOut;
  gatewayDecision = { id: 'gate', resolvedAt: '2026-10-20T05:47:32.163Z', resolvedAction: 'hold' };
  const view = submittingPresenter();
  await view._resolve('hold');
  assert.equal(view._actionTone, 'success');
  assert.doesNotMatch(view._actionMessage, /Failed/);
});

test('a timed-out decision reports what the gateway recorded, never a failure', async () => {
  resolveReply = timedOut;
  const outcomes: Array<[() => void, RegExp]> = [
    [() => (gatewayDecision = { id: 'gate' }), /has not applied this decision/],
    [
      () =>
        (gatewayDecision = {
          id: 'gate',
          resolvedAt: '2026-10-20T05:48:00.000Z',
          resolvedAction: 'abort',
        }),
      /resolved as abort instead/,
    ],
    [() => (gatewayDecision = { id: 'gate' }), /run could not be read/],
  ];
  for (const [index, [record, message]] of outcomes.entries()) {
    record();
    const view = submittingPresenter();
    runReadable = index !== 2;
    await view._resolve('hold');
    assert.match(view._actionMessage, message);
    assert.doesNotMatch(view._actionMessage, /Failed/);
    assert.notEqual(view._actionTone, 'error');
    assert.equal(view._acting, false);
  }
});

test('a refusal reads as failed unless this decision was applied by an earlier click', async () => {
  resolveReply = async () => {
    throw new Error('Decision already resolved');
  };
  gatewayDecision = { id: 'gate' };
  const refused = submittingPresenter();
  await refused._resolve('hold');
  assert.equal(refused._actionTone, 'error');
  assert.equal(refused._actionMessage, 'Failed to submit decision: Decision already resolved');

  gatewayDecision = { id: 'gate', resolvedAt: '2026-10-20T05:47:32.163Z', resolvedAction: 'hold' };
  const raced = submittingPresenter();
  await raced._resolve('hold');
  assert.equal(raced._actionTone, 'success');
});

test('a reply for a gate the view no longer shows leaves the shown gate alone', async () => {
  let reply!: () => void;
  resolveReply = () => new Promise((resolve) => (reply = () => resolve({})));
  const view = submittingPresenter();
  const submitting = view._resolve('hold');
  // The person opens another run at its own gate before the reply lands.
  Object.assign(view, {
    runId: 'run-b',
    decision: gateDecision('gate-b'),
    _actionMessage: '',
    _actionTone: '',
    _acting: false,
  });
  reply();
  await submitting;
  assert.equal(view._actionMessage, '');
  assert.equal(view._actionTone, '');
});

test('stale shared inputs refuse a direct handler call without sending a command', async () => {
  const view = submittingPresenter();
  queryReady = false;
  resolveWindows.length = 0;
  await view._resolve('hold');
  assert.deepEqual(resolveWindows, []);
  assert.match(view._actionMessage, /current run and evidence/);
  queryReady = true;
});

test('a lost connection drops its acknowledgement and clears only its request busy state', async () => {
  let reply!: () => void;
  resolveReply = () =>
    new Promise((resolve) => {
      reply = () => resolve({});
    });
  const view = submittingPresenter();
  const submitting = view._resolve('hold');
  assert.equal(view._acting, true);
  connection++;
  reply();
  await submitting;
  assert.equal(view._acting, false);
  assert.notEqual(view._actionTone, 'success');
});

test('an immediate repeated handler call cannot send the same decision twice', async () => {
  let reply!: () => void;
  resolveReply = () =>
    new Promise((resolve) => {
      reply = () => resolve({});
    });
  resolveWindows.length = 0;
  const view = submittingPresenter();
  const first = view._resolve('hold');
  await view._resolve('hold');
  assert.equal(resolveWindows.length, 1);
  reply();
  await first;
});

test('package refresh reports its result without adopting command-returned run records', async () => {
  const payload = { kind: 'ready', prPackage: { packageHash: 'old-package' } } as ReadyGatePayload;
  const decision = { ...gateDecision(), payload };
  const run = { id: 'run-a', decisions: [decision] } as Run;
  const view = makePresenter({
    runId: 'run-a',
    run,
    decision,
    _recoveryPhase: 'live',
    _selectedEvidenceKeys: ['old.png'],
  });
  refreshReply = async () => ({
    run: { id: 'wrong-run' },
    packageHash: 'new-package',
    preservedEvidenceKeys: ['new.png'],
    addedEvidenceKeys: [],
    droppedEvidenceKeys: [],
  });
  await view._refreshPublishPackage(payload);
  assert.equal(view.run, run);
  assert.equal(view.decision, decision);
  assert.deepEqual(view._selectedEvidenceKeys, ['old.png']);
  assert.equal(view._refreshingPackage, false);
  const refreshed = {
    ...decision,
    payload: { ...payload, prPackage: { ...payload.prPackage!, packageHash: 'new-package' } },
  };
  view.decision = refreshed;
  Reflect.get(view, '_applyPendingPackageSelection').call(view);
  assert.deepEqual(view._selectedEvidenceKeys, ['new.png']);
});

test('retiring a workspace clears the prior owner curation and file contents', () => {
  const view = makePresenter({
    _selectedEvidenceKeys: ['private.png'],
    _evidenceAttestationReason: 'private reason',
    _legacyTaskPromptText: 'private prompt',
    _fileDiff: 'private diff',
    _selectedFile: 'private.ts',
  });
  Object.assign(view, {
    _confirmTimer: {
      clear() {
        return undefined;
      },
    },
  });
  view._retireWorkspaceCommands();
  assert.equal(view._selectedEvidenceKeys, null);
  assert.equal(view._evidenceAttestationReason, '');
  assert.equal(view._legacyTaskPromptText, '');
  assert.equal(view._fileDiff, '');
  assert.equal(view._selectedFile, '');
});

test('expected read absence during ready branch diff stays neutral, selects first file on recovery, and surfaces late real failures', async (t) => {
  const { WorkspaceReadUnavailableError } = await import('./workspace-reads.js');
  const consoleError = t.mock.method(console, 'error', () => {});
  const view = makePresenter({
    decision: gateDecision(),
    _activeTab: 'diff',
    _recoveryPhase: 'rehydrating',
    _recoveryMessage: 'Refreshing ready workspace from gateway…',
  });
  let applyBranch!: (next: { files: GitBranchDiffFile[]; testFilePatterns?: string[] }) => void;
  let lateBranchError = '';
  Object.assign(view._reads, {
    read: async (
      method: string,
      params: { slotId: string; path?: string },
      apply: (value: unknown) => void,
    ) => {
      if (method === Methods.GIT_BRANCH_DIFF) {
        applyBranch = apply as typeof applyBranch;
        throw new WorkspaceReadUnavailableError('The local file watches are still arming.');
      }
      const value = { diff: `diff for ${params.path}` };
      apply(value);
      return value;
    },
    errorFor: (method: string) => (method === Methods.GIT_BRANCH_DIFF ? lateBranchError : ''),
  });
  view.updated(new Map());
  view._initialized = true;
  await view._loadBranchDiff();
  assert.equal(view._recoveryPhase, 'live');
  assert.equal(view._recoveryMessage, '');
  assert.equal(view._diffLoading, false);
  assert.equal(view._diffError, '');
  assert.equal(consoleError.mock.callCount(), 0);

  // A real error arriving later on the still-observed read surfaces recovery error state.
  lateBranchError = 'EACCES: permission denied';
  Reflect.get(view, '_onWorkspaceReadsChanged').call(view);
  assert.equal(view._recoveryPhase, 'error');
  assert.match(view._recoveryMessage, /retry when ready/i);

  // First successful observation recovers and selects the initial visible file once.
  lateBranchError = '';
  applyBranch({ files: [codeFile, testFile] });
  await flush();
  assert.equal(view._recoveryPhase, 'live');
  assert.equal(view._selectedFile, codeFile.path);
  assert.equal(view._fileDiff, `diff for ${codeFile.path}`);

  // Subsequent branch diff updates do not reset a user's file selection.
  await view._selectFile(testFile.path);
  applyBranch({ files: [codeFile, testFile] });
  await flush();
  assert.equal(view._selectedFile, testFile.path);

  // A background Diff-tab failure while another tab is active records _diffError without pausing the Ready gate.
  view._activeTab = 'evidence';
  view._diffError = '';
  view._recoveryPhase = 'live';
  lateBranchError = 'EACCES: background diff error';
  Reflect.get(view, '_onWorkspaceReadsChanged').call(view);
  assert.equal(view._recoveryPhase, 'live');
  assert.match(view._diffError, /EACCES/);
});

test('pinned ?tab=diff&snapshotDecision on an open ready gate verifies diffHash and never falls back to live slot Git diff', async (t) => {
  const heldContent = await import('../../held-content.js');
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { hash: '#run/run-1?tab=diff&snapshotDecision=dec-open' },
  });
  t.after(() => {
    if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation);
    else Reflect.deleteProperty(globalThis, 'location');
  });

  let gitBranchDiffCalls = 0;
  branchDiffReply = async () => {
    gitBranchDiffCalls += 1;
    return { files: [codeFile] };
  };
  t.after(() => {
    branchDiffReply = undefined;
  });
  let packageReply: VerifiedText =
    'diff --git a/src/gate.ts b/src/gate.ts\n--- a/src/gate.ts\n+++ b/src/gate.ts\n@@ -1 +1 @@\n-old\n+new\n';
  const view = makePresenter({
    decision: packageDecision('open-pkg'),
    _activeTab: 'diff',
  });
  view._packageDiffText = async () => packageReply;
  view.updated(new Map());
  view._initialized = true;

  // 1. Verified package diff renders directly without ever calling GIT_BRANCH_DIFF.
  await view._loadBranchDiff();
  assert.equal(gitBranchDiffCalls, 0);
  assert.equal(view._diffError, '');
  assert.equal(view._diffFiles.length, 1);
  assert.equal(view._diffFiles[0]?.path, 'src/gate.ts');

  // 2. Mismatched bytes fail closed instead of falling back to live slot Git diff.
  packageReply = heldContent.CONTENT_MISMATCH;
  await view._loadBranchDiff();
  assert.equal(gitBranchDiffCalls, 0);
  assert.deepEqual(view._diffFiles, []);
  assert.match(view._diffError, /does not match/i);

  // 3. Unavailable verified diff fails closed instead of falling back to live slot Git diff.
  packageReply = undefined;
  await view._loadBranchDiff();
  assert.equal(gitBranchDiffCalls, 0);
  assert.deepEqual(view._diffFiles, []);
  assert.match(view._diffError, /unavailable/i);
});

test('navigating from an unpinned open gate Diff tab to a pinned snapshot URL invalidates live reads and reloads', async (t) => {
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const loc = { hash: '#run/run-1?tab=diff' };
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: loc,
  });
  t.after(() => {
    if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation);
    else Reflect.deleteProperty(globalThis, 'location');
  });

  let resolveLiveDiff!: (value: { files: GitBranchDiffFile[] }) => void;
  branchDiffReply = () =>
    new Promise((resolve) => {
      resolveLiveDiff = resolve;
    });
  t.after(() => {
    branchDiffReply = undefined;
  });

  const view = makePresenter({
    decision: packageDecision('open-pkg'),
    _activeTab: 'diff',
  });
  let updateRequested = false;
  view.requestUpdate = () => {
    updateRequested = true;
  };
  view._packageDiffText = async () => undefined;
  view.updated(new Map());
  view._initialized = true;

  // Start an in-flight live GIT_BRANCH_DIFF read while unpinned.
  const inFlightLive = view._loadBranchDiff();
  await flush();

  // Navigate to a pinned snapshot URL for the same gate while the live read is in flight.
  loc.hash = '#run/run-1?tab=diff&snapshotDecision=dec-open';
  view._readViewStateFromHash();
  assert.equal(updateRequested, true);

  // Trigger updated() reconciliation: clears live diff state and triggers pinned reload.
  view.updated(new Map());
  // Late live GIT_BRANCH_DIFF completion is ignored because sourceIdentity & _branchRead changed.
  resolveLiveDiff({ files: [codeFile] });
  await inFlightLive;
  await flush();

  assert.deepEqual(view._diffFiles, []);
  assert.match(view._diffError, /unavailable/i);
});
