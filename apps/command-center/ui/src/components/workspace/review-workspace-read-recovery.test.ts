import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mock, test } from 'node:test';

import {
  type GitBranchDiffFile,
  type GitBranchDiffResult,
  type GitDiffResult,
  type GitShowBatchResult,
  type GitStatusResult,
  Methods,
  type ReviewGatePayload,
  type ReviewLineComment,
  type RunDecision,
} from '@farmslot/protocol';

import { FakeControllerHost } from '../../testing/fake-controller-host.js';
import { litText } from '../../testing/lit-text.js';
import { DiffTestFilterController } from '../shared/diff-test-filter-controller.js';

const mockCache = {
  contentWriteToken: () => 1,
  openContent: async () => undefined,
  openContentByAlias: async () => undefined,
  storeContent: async () => undefined,
};

mock.module('../runs/review-history-panel.js', { namedExports: {} });
mock.module('../diff-viewer/diff-review.js', { namedExports: {} });
mock.module('../diff-viewer/code-viewer.js', { namedExports: {} });
mock.module('../shared/media-lightbox.js', { namedExports: {} });
mock.module('../shared/step-artifacts.js', { namedExports: {} });
mock.module('../shared/diff-viewer-modal.js', { namedExports: {} });
mock.module('./recipe-output-panel.js', { namedExports: {} });
mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      connectionState: 'connected',
      connectionEpoch: 1,
      onConnectionChange: () => () => undefined,
      request: async () => assert.fail('Unexpected direct gateway.request'),
    },
  },
});
mock.module('../../resource-cache.js', {
  namedExports: {
    getResourceCache: () => mockCache,
    getResourceNativeOwnerId: () => undefined,
    getResourceWorkspaceAccess: () => 'farm',
    getResourceWorkspaceKey: () => 'review-test-owner',
    subscribeResourceCache: () => () => undefined,
  },
});
mock.module('../../utils/reconnect.js', {
  namedExports: {
    currentRecoveryEpoch: () => 1,
    isRecoveryEpochCurrent: (epoch: number) => epoch === 1,
  },
});
Object.defineProperty(globalThis, 'location', {
  configurable: true,
  value: new URL('http://localhost/'),
});
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: { location: new URL('http://localhost/#runs') },
});

const { ReviewWorkspace } = await import('./review-workspace.js');
const { WorkspaceReadUnavailableError } = await import('./workspace-reads.js');

type ReadHandler = (
  method: string,
  params: Record<string, unknown>,
  apply: (value: unknown) => void,
) => Promise<unknown>;

function makeReviewWorkspace(options: {
  read: ReadHandler;
  errorFor?: (method: string) => string;
  released?: string[];
  payload?: Partial<ReviewGatePayload>;
  branch?: string;
  slotBranch?: string;
}) {
  const view = Object.create(ReviewWorkspace.prototype) as InstanceType<typeof ReviewWorkspace>;
  const decision: RunDecision = {
    id: 'dec-1',
    type: 'review_posting',
    title: 'Review changes',
    description: 'Review diff before posting.',
    actions: [{ id: 'post', label: 'Post review', style: 'primary' }],
    createdAt: '2026-12-01T00:00:00Z',
    payload: {
      kind: 'review',
      prNumber: null,
      repo: null,
      recommendation: 'comment',
      reviewMd: 'Looks good.',
      lineComments: [],
      ...options.payload,
    },
  };
  Object.assign(view, { requestUpdate: () => undefined });
  Object.assign(view, {
    slotId: 'slot-1',
    runId: 'run-1',
    branch: options.branch ?? 'feat/test',
    slotBranch: options.slotBranch ?? '',
    workspaceView: false,
    decision,
    _recoveryEpoch: 1,
    _recoveryPhase: 'rehydrating',
    _recoveryMessage: 'Refreshing review workspace from gateway…',
    _diffFiles: [] as GitBranchDiffFile[],
    _diffTestPatterns: null,
    _selectedFile: '',
    _fileDiff: '',
    _diffLoading: false,
    _fileDiffLoading: false,
    _selectedFileDiffError: '',
    _diffError: '',
    _branchMismatch: false,
    _branchStatusPending: false,
    _sourceLoadEpoch: 0,
    _selectedCommentIdx: -1,
    _commentFileContent: '',
    _commentFileError: '',
    _commentFileUnavailable: false,
    _commentFileLoading: false,
    _revealLine: 0,
    requestUpdate: () => undefined,
    _syncSourceToHash: () => undefined,
    _showReviewDiff: async () => false,
    _reviewDiffText: async () => undefined,
    _queries: {
      decision,
      ready: true,
      capture: () => ({ ownsView: () => true, current: () => true }),
    },
    _reads: {
      read: options.read,
      errorFor: options.errorFor ?? (() => ''),
      releaseMethods: (methods: string[]) => {
        options.released?.push(...methods);
      },
      clear: () => undefined,
    },
  });
  Object.defineProperty(view, '_usesMockData', { value: false });
  Object.assign(view, {
    _testFilter: new DiffTestFilterController(new FakeControllerHost(), {
      patterns: () => view._diffTestPatterns,
      onChange: () => undefined,
    }),
  });
  return view;
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test('review workspace resumes branch diff loading when GIT_STATUS recovers from expected absence', async () => {
  const fileA: GitBranchDiffFile = { path: 'src/a.ts', status: 'M', additions: 2, deletions: 1 };
  let applyStatus!: (next: GitStatusResult) => void;
  const methods: string[] = [];
  const view = makeReviewWorkspace({
    branch: 'feat/test',
    slotBranch: '',
    read: async (method, _params, apply) => {
      methods.push(method);
      if (method === Methods.GIT_STATUS) {
        applyStatus = apply as typeof applyStatus;
        throw new WorkspaceReadUnavailableError('The local file watches are still arming.');
      }
      if (method === Methods.GIT_BRANCH_DIFF) {
        const result: GitBranchDiffResult = {
          base: 'main',
          head: 'feat/test',
          files: [fileA],
          totalAdditions: 2,
          totalDeletions: 1,
        };
        apply(result);
        return result;
      }
      const diff: GitDiffResult = { diff: '+ok' };
      apply(diff);
      return diff;
    },
  });

  await Reflect.get(view, '_loadBranchDiff').call(view, 1);
  assert.equal(view._recoveryPhase, 'live');
  assert.equal(view._diffLoading, false);
  assert.equal(view._branchMismatch, false);
  assert.deepEqual(methods, [Methods.GIT_STATUS]);

  // First usable GIT_STATUS update on the matching branch resumes branch diff loading.
  applyStatus({ branch: 'feat/test', headSha: 'abc', ahead: 0, behind: 0, changes: [] });
  await flush();
  await flush();
  assert.deepEqual(methods, [Methods.GIT_STATUS, Methods.GIT_BRANCH_DIFF, Methods.GIT_DIFF]);
  assert.deepEqual(view._diffFiles, [fileA]);
  assert.equal(view._selectedFile, 'src/a.ts');
  assert.equal(view._fileDiff, '+ok');
});

test('review workspace keeps finding source subscribed and offers neutral retry on expected GIT_SHOW absence', async () => {
  const released: string[] = [];
  let applyShow!: (next: GitShowBatchResult) => void;
  const comment: ReviewLineComment = {
    path: 'src/a.ts',
    line: 2,
    body: 'Check this line',
    severity: 'major',
  };
  const view = makeReviewWorkspace({
    released,
    payload: {
      lineComments: [comment],
      reviewSnapshot: {
        baseSha: '1'.repeat(40),
        headSha: '2'.repeat(40),
        capturedAt: '2026-12-01T00:00:00Z',
        source: 'local-git',
      },
    },
    read: async (method, _params, apply) => {
      if (method === Methods.GIT_SHOW) {
        applyShow = apply as typeof applyShow;
        throw new WorkspaceReadUnavailableError('The local file watches are still arming.');
      }
      throw new Error(`unexpected ${method}`);
    },
  });

  view._recoveryPhase = 'live';
  await Reflect.get(view, '_navigateToComment').call(view, comment, 0, false);
  assert.equal(view._commentFileLoading, false);
  assert.equal(view._commentFileError, '');
  assert.equal(view._commentFileUnavailable, true);
  // Only the pre-read cleanup release occurred; finally kept GIT_SHOW subscribed.
  assert.deepEqual(released, [Methods.GIT_SHOW]);

  const panelText = litText(Reflect.get(view, '_renderCodePanel').call(view));
  assert.match(panelText, /temporarily unavailable/i);
  assert.match(panelText, /Retry source/);

  // Late observer hydration decodes, verifies, populates finding source, and releases GIT_SHOW.
  const content = 'line1\nline2\nline3\n';
  const bytes = Buffer.from(content, 'utf8');
  const blobId = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  applyShow({
    entries: [
      {
        path: 'src/a.ts',
        status: 'ok',
        id: blobId,
        content: bytes.toString('base64'),
      },
    ],
    cursor: '',
    hasMore: false,
  });
  const deadline = Date.now() + 2000;
  while (!view._commentFileContent && Date.now() < deadline) await flush();
  assert.equal(view._commentFileContent, content);
  assert.equal(view._commentFileUnavailable, false);
  assert.equal(view._revealLine, 2);
  assert.deepEqual(released, [Methods.GIT_SHOW, Methods.GIT_SHOW]);
});

test('review workspace surfaces late real failures after expected absence and runs one-time initial selection on recovery', async () => {
  const fileA: GitBranchDiffFile = { path: 'src/a.ts', status: 'M', additions: 1, deletions: 0 };
  const fileB: GitBranchDiffFile = { path: 'src/b.ts', status: 'M', additions: 1, deletions: 0 };
  let applyBranch!: (next: GitBranchDiffResult) => void;
  let lateError = '';
  const view = makeReviewWorkspace({
    slotBranch: 'feat/test',
    errorFor: (method) => (method === Methods.GIT_BRANCH_DIFF ? lateError : ''),
    read: async (method, params, apply) => {
      if (method === Methods.GIT_BRANCH_DIFF) {
        applyBranch = apply as typeof applyBranch;
        throw new WorkspaceReadUnavailableError('The local file watches are still arming.');
      }
      const diff: GitDiffResult = { diff: `diff:${params.path}` };
      apply(diff);
      return diff;
    },
  });

  await Reflect.get(view, '_loadBranchDiff').call(view, 1);
  assert.equal(view._recoveryPhase, 'live');
  assert.equal(view._diffLoading, false);

  // Late real error triggers error recovery state.
  lateError = 'EACCES: permission denied';
  Reflect.get(view, '_onWorkspaceReadsChanged').call(view);
  assert.equal(view._recoveryPhase, 'error');
  assert.match(view._recoveryMessage, /retry when ready/i);

  // Recovery runs one-time initial selection without resetting a subsequent user selection.
  lateError = '';
  applyBranch({
    base: 'main',
    head: 'feat/test',
    files: [fileA, fileB],
    totalAdditions: 2,
    totalDeletions: 0,
  });
  await flush();
  assert.equal(view._recoveryPhase, 'live');
  assert.equal(view._selectedFile, 'src/a.ts');
  assert.equal(view._fileDiff, 'diff:src/a.ts');

  await Reflect.get(view, '_selectFile').call(view, 'src/b.ts', false);
  assert.equal(view._selectedFile, 'src/b.ts');
  applyBranch({
    base: 'main',
    head: 'feat/test',
    files: [fileA, fileB],
    totalAdditions: 2,
    totalDeletions: 0,
  });
  await flush();
  assert.equal(view._selectedFile, 'src/b.ts', 'Later updates keep the user-selected file');
});

test('review workspace clears recovery error when GIT_STATUS recovers to a branch mismatch', async () => {
  let applyStatus!: (next: GitStatusResult) => void;
  let statusError = '';
  const view = makeReviewWorkspace({
    branch: 'feat/expected',
    slotBranch: '',
    errorFor: (method) => (method === Methods.GIT_STATUS ? statusError : ''),
    read: async (method, _params, apply) => {
      if (method === Methods.GIT_STATUS) {
        applyStatus = apply as typeof applyStatus;
        throw new WorkspaceReadUnavailableError('The local file watches are still arming.');
      }
      throw new Error(`unexpected ${method}`);
    },
  });

  await Reflect.get(view, '_loadBranchDiff').call(view, 1);
  statusError = 'EACCES: transient status error';
  Reflect.get(view, '_onWorkspaceReadsChanged').call(view);
  assert.equal(view._recoveryPhase, 'error');

  statusError = '';
  applyStatus({ branch: 'main', headSha: 'abc', ahead: 0, behind: 0, changes: [] });
  assert.equal(view._branchMismatch, true);
  assert.equal(view._recoveryPhase, 'live');
  assert.equal(view._recoveryMessage, '');
});

test('leaving an unavailable finding retires GIT_SHOW and shows late GIT_DIFF errors in the selected file pane', async () => {
  const released: string[] = [];
  const comment: ReviewLineComment = {
    path: 'src/a.ts',
    line: 2,
    body: 'Check this line',
    severity: 'major',
  };
  let lateShowError = '';
  let lateDiffError = '';
  const view = makeReviewWorkspace({
    released,
    payload: {
      lineComments: [comment],
      reviewSnapshot: {
        baseSha: '1'.repeat(40),
        headSha: '2'.repeat(40),
        capturedAt: '2026-12-01T00:00:00Z',
        source: 'local-git',
      },
    },
    errorFor: (method) => {
      if (method === Methods.GIT_SHOW) return lateShowError;
      if (method === Methods.GIT_DIFF) return lateDiffError;
      return '';
    },
    read: async (method) => {
      if (method === Methods.GIT_SHOW || method === Methods.GIT_DIFF) {
        throw new WorkspaceReadUnavailableError('The local file watches are still arming.');
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  view._recoveryPhase = 'live';
  view._diffFiles = [{ path: 'src/b.ts', status: 'M', additions: 1, deletions: 0 }];

  // Open finding -> GIT_SHOW stays subscribed.
  await Reflect.get(view, '_navigateToComment').call(view, comment, 0, false);
  assert.equal(view._commentFileUnavailable, true);
  released.length = 0;

  // Leave finding for a file tab -> GIT_SHOW is retired and late GIT_SHOW error cannot overwrite diff.
  await Reflect.get(view, '_selectFile').call(view, 'src/b.ts', false);
  assert.ok(released.includes(Methods.GIT_SHOW));
  lateShowError = 'stale finding failure';
  Reflect.get(view, '_onWorkspaceReadsChanged').call(view);
  assert.equal(view._commentFileError, '');

  // Late GIT_DIFF error surfaces directly in the selected file diff pane with a Retry diff button.
  lateShowError = '';
  lateDiffError = 'EACCES: cannot diff src/b.ts';
  Reflect.get(view, '_onWorkspaceReadsChanged').call(view);
  assert.equal(view._selectedFileDiffError, 'EACCES: cannot diff src/b.ts');
  const text = litText(Reflect.get(view, '_renderCodePanel').call(view));
  assert.match(text, /EACCES: cannot diff src\/b\.ts/);
  assert.match(text, /Retry diff/);
});
