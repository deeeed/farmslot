import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mock, test } from 'node:test';

import { createDraftStore, createMemoryDraftStorage } from '@farmslot/local-store/drafts';
import {
  createGatewayResourceCache,
  type GatewayResourceCache,
  type ResourceCacheTransport,
  resourceQuery,
  type ResourceReadResult,
} from '@farmslot/protocol/client-cache';

import { FakeControllerHost } from '../../testing/fake-controller-host.js';

import type { OpenFile } from './slot-view-model.js';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
let reply: () => Promise<unknown> = async () => ({ ok: true });
const gateway = {
  connectionState: 'disconnected',
  connectionEpoch: 1,
  resourceConnectionId: 1,
  authenticatedConnection: { capabilities: { conditionalFileWrites: true } },
  request: (method: string, params: Record<string, unknown>) => {
    requests.push({ method, params });
    return reply();
  },
};
mock.module('../../gateway-client.js', { namedExports: { gateway } });
let hashRead: () => Promise<unknown> = async () => ({ status: 'ready', data: { hash: 'h1' } });
let draftScope: string | undefined;
let liveResourceCache: GatewayResourceCache | undefined;
let resourceWorkspaceKey: string | undefined;
mock.module('../../resource-cache.js', {
  namedExports: {
    getEditorDraftScopeId: () => draftScope,
    getResourceCache: () => liveResourceCache ?? { retry: () => hashRead() },
    getResourceNativeOwnerId: () => resourceWorkspaceKey,
    getResourceWorkspaceAccess: () => 'farm',
    getResourceWorkspaceKey: () => resourceWorkspaceKey,
    subscribeResourceCache: () => () => undefined,
  },
});
const heldReads: Array<{ path: string; signal?: AbortSignal }> = [];
mock.module('../../held-run-diff.js', {
  namedExports: {
    heldRunFileDiff: async (
      _cache: unknown,
      _run: unknown,
      path: string,
      { signal }: { signal?: AbortSignal } = {},
    ) => {
      heldReads.push({ path, signal });
      return path === 'src/held.ts' ? 'diff --git a/src/held.ts b/src/held.ts' : undefined;
    },
    heldRunFileContent: async (
      _cache: unknown,
      _run: unknown,
      path: string,
      { signal }: { signal?: AbortSignal } = {},
    ) => {
      heldReads.push({ path, signal });
      return path === 'notes/untracked.md' ? 'held new side\n' : undefined;
    },
  },
});

mock.module('../../state.js', {
  namedExports: {
    getState: () => ({ fleetObservation: { status: 'ready' }, fleet: { slots: [] } }),
    isFleetCurrent: () => true,
  },
});

const { withSlotWorkbench } = await import('../../testing/slot-workbench.js');
const {
  handleSlotViewChangeSelect,
  handleSlotViewFileSelect,
  handleSlotViewTreeAction,
  initSlotViewLive,
  loadSlotViewDiffContent,
  openSlotViewFile,
  teardownSlotViewLive,
} = await import('./slot-view-live-effects.js');
const { createSlotViewFile } = await import('./slot-view-new-file.js');
const { editSlotViewFile, saveSlotViewDraft, slotViewEditable } =
  await import('./slot-view-edit-effects.js');
type View = Parameters<typeof loadSlotViewDiffContent>[0];

function makeView(files: readonly OpenFile[] = []): View {
  const view = {
    slotId: 'slot-a',
    _isLive: true,
    _recoveryEpoch: 1,
    _linkedRun: { id: 'run-1', slotId: 'slot-a' },
    _liveDiffContents: new Map(),
    _liveFileContents: new Map(),
    _liveFileHashes: new Map(),
    // Offline with nothing stored, the per-file read never answers.
    _workspaceReads: { version: 0, read: () => new Promise(() => {}), owns: () => false },
  } as unknown as View;
  return withSlotWorkbench(view, files);
}

// Without the fallback the read never answers, so the test fails by its timeout, not a hang.
test(
  "offline, a per-file diff with nothing stored shows the held run diff's section",
  { timeout: 5000 },
  async () => {
    heldReads.length = 0;
    gateway.connectionState = 'disconnected';
    const view = makeView();
    assert.equal(await loadSlotViewDiffContent(view, 'src/held.ts'), true);
    assert.equal(
      view._liveDiffContents.get('src/held.ts'),
      'diff --git a/src/held.ts b/src/held.ts',
    );
    assert.equal(heldReads[0].signal?.aborted, true, 'the held read stops once a section is shown');

    // Online, the per-file read alone answers; the held diff is never observed.
    gateway.connectionState = 'connected';
    void loadSlotViewDiffContent(makeView(), 'src/held.ts');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(heldReads.length, 1);
  },
);

// Without the fallback the fs.read never answers, so the test fails by its timeout, not a hang.
test(
  'offline, selecting an untracked change opens it read-only from the held run diff',
  { timeout: 5000 },
  async () => {
    heldReads.length = 0;
    gateway.connectionState = 'disconnected';
    const view = makeView();
    await handleSlotViewChangeSelect(view, 'notes/untracked.md', '?');
    assert.equal(view._liveFileContents.get('notes/untracked.md'), 'held new side\n');
    assert.equal(view._liveFileHashes.get('notes/untracked.md'), undefined, 'no hash: read-only');
    assert.deepEqual(view._openFiles, [
      { path: 'notes/untracked.md', type: 'file', pinned: false },
    ]);
    assert.equal(view._activeFile, 'notes/untracked.md');
    assert.equal(heldReads[0].signal?.aborted, true, 'the held read stops once the file opens');

    // Online, fs.read alone answers; the held diff is never observed.
    gateway.connectionState = 'connected';
    void handleSlotViewChangeSelect(makeView(), 'notes/untracked.md', 'A');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(heldReads.length, 1);
  },
);

test("a file deleted from slot A after the view moved to slot B leaves B's tabs and notices alone", async () => {
  gateway.connectionState = 'connected';
  Object.assign(globalThis, { confirm: () => true });
  const slotFor = (slot: string, currentRunId: string) => ({
    slot,
    machine: 'mac',
    health: { ssh: 'LOCAL' },
    currentRunId,
  });
  for (const outcome of ['deleted', 'refused'] as const) {
    requests.length = 0;
    let reloads = 0;
    const view = Object.assign(makeView([{ path: 'src/a.ts', type: 'file', pinned: true }]), {
      _slot: slotFor('slot-a', 'run-1'),
      _isRecoveryBlocked: false,
      _conditionalWritesRefused: new Set(),
      _nodesQuery: { state: { data: { nodes: [] } } },
      _editNotice: '',
      _reloadTree: () => reloads++,
    });
    Object.assign(view._workspaceReads, { ready: true });
    let readHash!: () => void;
    hashRead = () =>
      new Promise((resolve) => {
        readHash = () => resolve({ status: 'ready', data: { hash: 'h1' } });
      });
    reply = async () => {
      if (outcome === 'deleted') return { ok: true };
      throw Object.assign(new Error('changed'), {
        code: 'FS_CONFLICT',
        details: { reason: 'hash' },
      });
    };
    const deleting = handleSlotViewTreeAction(view, {
      action: 'delete',
      path: 'src/a.ts',
      type: 'file',
    });
    // While A's file hash is read, the view moves to slot B, which has the same path open.
    Object.assign(view, {
      slotId: 'slot-b',
      _slot: slotFor('slot-b', 'run-b'),
      _linkedRun: { id: 'run-b', slotId: 'slot-b' },
    });
    readHash();
    await deleting;
    assert.deepEqual(
      requests.map(({ params }) => [params.slotId, params.runId]),
      [['slot-a', 'run-1']],
      `${outcome}: the delete goes to the slot and run it was asked for`,
    );
    assert.deepEqual(view._openFiles, [{ path: 'src/a.ts', type: 'file', pinned: true }], outcome);
    assert.equal(view._activeFile, 'src/a.ts', outcome);
    assert.equal(view._editNotice, '', outcome);
    assert.equal(reloads, 0, outcome);
  }
});

/** A workspace whose reads answer at once, and which knows which files have a read open. */
function editableView() {
  const opened = new Map<string, { content: string; hash: string }>();
  const files = new Map([['src/cached.ts', 'cached\n']]);
  const reads = {
    version: 0,
    ready: true,
    owns: () => true,
    read: async (_method: string, params: { path: string }) => {
      const content = files.get(params.path) ?? '';
      const result = { content, hash: sha256(content) };
      opened.set(params.path, result);
      return result;
    },
    stateOf: (_method: string, params: { path: string }) =>
      opened.has(params.path) ? { status: 'ready', data: opened.get(params.path) } : undefined,
  };
  const view = Object.assign(makeView(), {
    _slot: { slot: 'slot-a', machine: 'mac', health: { ssh: 'LOCAL' }, currentRunId: 'run-1' },
    _isRecoveryBlocked: false,
    _conditionalWritesRefused: new Set(),
    _nodesQuery: { state: { data: { nodes: [] } } },
    _workspaceReads: reads,
    _draftStore: createDraftStore(createMemoryDraftStorage()),
    _fileDrafts: new Map(),
    _slotDrafts: [],
    _draftRefresh: 0,
    _autosaveArmed: new Map(),
    _autosaveTimers: new Map(),
    _autosaveWaiting: new Set(),
    _userSaves: new Map(),
    _saveFeedback: '',
    _editNotice: '',
    _saveRefused: new Set(),
    _saveConflicts: new Map(),
    _fileChangedNotice: '',
    _newFilePrompt: true,
    _newFilePath: 'src/new.ts',
    _loadFileIndex: () => undefined,
  });
  Object.assign(view, {
    _openFile: (path: string, type: 'file' | 'diff', pin: boolean) =>
      openSlotViewFile(view, path, type, pin),
  });
  return { view, opened };
}

test('a created file opens through its own read, so it can be edited and saved at once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  gateway.connectionState = 'connected';
  draftScope = 'scope-a';
  requests.length = 0;
  reply = async () => ({ ok: true, hash: sha256('') });
  const { view, opened } = editableView();
  await createSlotViewFile(view);
  assert.ok(opened.has('src/new.ts'), 'the new file has its own read');
  assert.equal(view._activeFile, 'src/new.ts');
  assert.equal(slotViewEditable(view, 'src/new.ts'), true);
  await editSlotViewFile(view, 'src/new.ts', 'export {};\n');
  assert.equal(await saveSlotViewDraft(view, 'src/new.ts'), true);
  assert.deepEqual(requests.at(-1)?.params, {
    slotId: 'slot-a',
    path: 'src/new.ts',
    content: 'export {};\n',
    expectedHash: sha256(''),
    runId: 'run-1',
  });
  draftScope = undefined;
});

test('selecting a file whose text is cached opens its own read when none is open', async () => {
  gateway.connectionState = 'connected';
  const { view, opened } = editableView();
  view._liveFileContents = new Map([['src/cached.ts', 'cached\n']]);
  await handleSlotViewFileSelect(view, 'src/cached.ts');
  assert.ok(opened.has('src/cached.ts'));
  assert.equal(view._liveFileHashes.get('src/cached.ts'), sha256('cached\n'));
  assert.equal(view._activeFile, 'src/cached.ts');
});

test('a slow file never opens a workbench the operator closed meanwhile', async (t) => {
  gateway.connectionState = 'connected';
  const { view } = editableView();
  let answer!: () => void;
  const slow = new Promise<void>((resolve) => (answer = resolve));
  const { read } = view._workspaceReads;
  t.mock.method(view._workspaceReads, 'read', async (...args: unknown[]) => {
    await slow;
    return Reflect.apply(read, view._workspaceReads, args);
  });
  const selected = handleSlotViewFileSelect(view, 'src/slow.ts');
  assert.equal(view._activeFile, 'src/slow.ts', 'it opens at once');
  view._workbench.setPosition('closed');
  answer();
  await selected;
  assert.equal(view._workbench.isOpen, false);
});

test('a URL-opened branch diff does not paint a retired read cancellation', async (t) => {
  const { loadShownSlotViewTabs } = await import('./slot-view-tab-content.js');
  const { slotFileTab } = await import('./slot-view-tabs.js');
  const { WorkspaceReadCancelledError } = await import('../workspace/workspace-reads.js');
  const { branchDiffKey } = await import('./slot-view-model.js');
  const view = makeView();
  view._linkedRun = null;
  let rejectRead!: (error: Error) => void;
  t.mock.method(
    view._workspaceReads,
    'read',
    () =>
      new Promise<never>((_resolve, reject) => {
        rejectRead = reject;
      }),
  );
  view._workbench.open(slotFileTab(branchDiffKey('a'.repeat(40), 'b'.repeat(40), 'src/proof.ts')));
  const pending = loadShownSlotViewTabs(view);
  // Recovery clears rendered state before the retired read rejects.
  view._liveDiffContents.clear();
  rejectRead(new WorkspaceReadCancelledError());
  await pending;
  assert.equal(view._liveDiffContents.size, 0);
  assert.equal(view._openFiles[0]?.type, 'diff');
});

test('a URL-opened branch diff retains a real read failure', async (t) => {
  const { loadShownSlotViewTabs } = await import('./slot-view-tab-content.js');
  const { slotFileTab } = await import('./slot-view-tabs.js');
  const { branchDiffKey } = await import('./slot-view-model.js');
  const view = makeView();
  view._linkedRun = null;
  t.mock.method(view._workspaceReads, 'read', () =>
    Promise.reject(new Error('EACCES: permission denied')),
  );
  view._workbench.open(slotFileTab(branchDiffKey('a'.repeat(40), 'b'.repeat(40), 'src/proof.ts')));
  await loadShownSlotViewTabs(view);
  assert.match([...view._liveDiffContents.values()].join(''), /EACCES/);
});

test(
  'initSlotViewLive unblocks cleanly on expected read absence for a historical run and still hydrates if data arrives later',
  { timeout: 5000 },
  async (t) => {
    const { WorkspaceReads } = await import('../workspace/workspace-reads.js');
    gateway.connectionState = 'connected';
    gateway.connectionEpoch = 1;
    let mode: 'absent' | 'ready' = 'absent';
    const transport: ResourceCacheTransport = {
      getConnection: () => ({
        id: 1,
        connected: true,
        authMode: 'none',
        scope: { gatewayUrl: 'ws://slot-live.test' },
        capabilities: {
          httpBearerAuth: true,
          voiceInstructionFormatting: false,
          resourceChanges: {
            version: 1,
            epoch: 'slot-live',
            versionLists: false,
            observedReads: 1,
            workspaceReads: 1,
          },
        },
      }),
      resynchronize() {},
      onConnectionChange: () => () => {},
      onResourceChanged: () => () => {},
      request: async <T>(method: string, params: unknown) => {
        if (mode === 'absent') {
          throw Object.assign(new Error('Run no longer owns this slot workspace'), {
            code: 'RESOURCE_OBSERVATION_UNAVAILABLE',
          });
        }
        const query = resourceQuery(method as 'fs.list' | 'git.status', params, 'slot-owner');
        const data =
          method === 'fs.list'
            ? { entries: [{ name: 'README.md', path: 'README.md', type: 'file' }] }
            : { branch: 'main', headSha: 'abc123', ahead: 0, behind: 0, changes: [] };
        return {
          data,
          resourceState: {
            epoch: 'slot-live',
            dependencies: query.dependencies.map((key) => ({ key, revision: 1 })),
          },
        } as ResourceReadResult<T>;
      },
    };
    const ownedCache = createGatewayResourceCache({ transport });
    liveResourceCache = ownedCache;
    resourceWorkspaceKey = 'slot-owner';
    const host = new FakeControllerHost();
    let historyRestored = 0;
    const view = Object.assign(makeView(), {
      slotId: 'macwork-coredev-1',
      _linkedRun: { id: 'completed-run-1', slotId: 'macwork-coredev-1' },
      _showIgnored: true,
      _wsLoading: false,
      _wsError: '',
      _recoveryPhase: 'live' as 'live' | 'stale' | 'rehydrating' | 'error',
      _recoveryMessage: '',
      _liveEntries: [] as Array<{ name: string; path: string; type: string }>,
      _liveGitData: null as { branch: string } | null,
      _pinnedFolder: '',
      _loadFileIndex: () => {},
      _restoreTabs: async () => {},
      _restoreHistoryFromUrl: () => {
        historyRestored++;
      },
      _autoPinTaskFolder: () => {},
      _detectPR: async () => {},
      _loadBranchDiff: () => {},
      _loadPinnedEntries: () => {},
    });
    const reads = new WorkspaceReads(
      host,
      () => {
        if (reads.ready) {
          view._recoveryPhase = 'live';
          view._recoveryMessage = '';
          view._wsError = '';
        } else if (reads.settledOrUnavailable && view._recoveryPhase === 'rehydrating') {
          view._recoveryPhase = 'live';
          view._recoveryMessage = '';
        }
      },
      () => view._linkedRun?.id,
    );
    Object.assign(view, {
      _workspaceReads: reads,
      _teardownLive: () => teardownSlotViewLive(view),
    });
    Object.defineProperty(view, '_isRecoveryBlocked', {
      get() {
        return view._isLive && !view._workspaceReads.hasData && view._recoveryPhase !== 'live';
      },
    });
    host.connect();
    t.after(async () => {
      host.disconnect();
      await ownedCache.dispose();
      liveResourceCache = undefined;
      resourceWorkspaceKey = undefined;
    });

    await initSlotViewLive(view, 1);

    assert.equal(view._recoveryPhase, 'live');
    assert.equal(view._isRecoveryBlocked, false);
    assert.equal(view._wsLoading, false);
    assert.equal(view._wsError, '');
    assert.equal(view._recoveryMessage, '');
    assert.equal(view._workspaceReads.status, '');
    assert.equal(view._workspaceReads.ready, false);
    assert.equal(historyRestored, 1);

    // The observer stays subscribed: if data arrives later, it hydrates automatically.
    mode = 'ready';
    await view._workspaceReads.retry();
    assert.equal(view._workspaceReads.ready, true);
    assert.equal(view._liveEntries.length, 1);
    assert.equal(view._liveEntries[0]?.path, 'README.md');
    assert.equal(view._liveGitData?.branch, 'main');
  },
);

test(
  'initSlotViewLive unblocks even when FS_LIST reports expected absence while GIT_STATUS is still pending',
  { timeout: 5000 },
  async (t) => {
    const { WorkspaceReads } = await import('../workspace/workspace-reads.js');
    gateway.connectionState = 'connected';
    gateway.connectionEpoch = 1;
    let rejectGit!: (error: Error) => void;
    const transport: ResourceCacheTransport = {
      getConnection: () => ({
        id: 1,
        connected: true,
        authMode: 'none',
        scope: { gatewayUrl: 'ws://slot-live-staggered.test' },
        capabilities: {
          httpBearerAuth: true,
          voiceInstructionFormatting: false,
          resourceChanges: {
            version: 1,
            epoch: 'slot-live-staggered',
            versionLists: false,
            observedReads: 1,
            workspaceReads: 1,
          },
        },
      }),
      resynchronize() {},
      onConnectionChange: () => () => {},
      onResourceChanged: () => () => {},
      request: <T>(method: string) => {
        if (method === 'fs.list') {
          return Promise.reject(
            Object.assign(new Error('Run no longer owns this slot workspace'), {
              code: 'RESOURCE_OBSERVATION_UNAVAILABLE',
            }),
          );
        }
        return new Promise<ResourceReadResult<T>>((_resolve, reject) => {
          rejectGit = reject;
        });
      },
    };
    const ownedCache = createGatewayResourceCache({ transport });
    liveResourceCache = ownedCache;
    resourceWorkspaceKey = 'slot-owner-staggered';
    const host = new FakeControllerHost();
    const view = Object.assign(makeView(), {
      slotId: 'macwork-coredev-1',
      _linkedRun: { id: 'completed-run-2', slotId: 'macwork-coredev-1' },
      _showIgnored: true,
      _wsLoading: false,
      _wsError: '',
      _recoveryPhase: 'live' as 'live' | 'stale' | 'rehydrating' | 'error',
      _recoveryMessage: '',
      _liveEntries: [],
      _liveGitData: null,
      _pinnedFolder: '',
      _loadFileIndex: () => {},
      _restoreTabs: async () => {},
      _restoreHistoryFromUrl: () => {},
      _autoPinTaskFolder: () => {},
      _detectPR: async () => {},
      _loadBranchDiff: () => {},
      _loadPinnedEntries: () => {},
    });
    const reads = new WorkspaceReads(
      host,
      () => {},
      () => view._linkedRun?.id,
    );
    Object.assign(view, {
      _workspaceReads: reads,
      _teardownLive: () => teardownSlotViewLive(view),
    });
    Object.defineProperty(view, '_isRecoveryBlocked', {
      get() {
        return view._isLive && !view._workspaceReads.hasData && view._recoveryPhase !== 'live';
      },
    });
    host.connect();
    t.after(async () => {
      host.disconnect();
      await ownedCache.dispose();
      liveResourceCache = undefined;
      resourceWorkspaceKey = undefined;
    });

    await initSlotViewLive(view, 1);

    assert.equal(view._recoveryPhase, 'live');
    assert.equal(view._isRecoveryBlocked, false);
    assert.equal(view._wsError, '');
    assert.equal(view._wsLoading, false);
    assert.equal(view._workspaceReads.ready, false);

    // Once GIT_STATUS also reports expected absence, status clears to ''.
    rejectGit(
      Object.assign(new Error('Run no longer owns this slot workspace'), {
        code: 'RESOURCE_OBSERVATION_UNAVAILABLE',
      }),
    );
    const deadline = Date.now() + 2000;
    while (view._workspaceReads.status !== '' && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 1));
    assert.equal(view._workspaceReads.status, '');
    assert.equal(view._workspaceReads.ready, false);
  },
);

test(
  'expected read absence unblocks browsing while keeping live-slot mutations strictly blocked, and unrelated ENOENT reads do not block mutations',
  { timeout: 5000 },
  async (t) => {
    const { WorkspaceReads } = await import('../workspace/workspace-reads.js');
    const { SlotViewState } = await import('./slot-view-state.js');
    const { toggleSlotViewManualMode } = await import('./slot-view-control-effects.js');
    const { runConfiguredSlotViewAction } = await import('./slot-view-slot-action-effects.js');
    gateway.connectionState = 'connected';
    gateway.connectionEpoch = 1;
    requests.length = 0;
    let mode: 'absent' | 'ready' = 'absent';
    const transport: ResourceCacheTransport = {
      getConnection: () => ({
        id: 1,
        connected: true,
        authMode: 'none',
        scope: { gatewayUrl: 'ws://slot-mutations.test' },
        capabilities: {
          httpBearerAuth: true,
          voiceInstructionFormatting: false,
          resourceChanges: {
            version: 1,
            epoch: 'slot-mutations',
            versionLists: false,
            observedReads: 1,
            workspaceReads: 1,
          },
        },
      }),
      resynchronize() {},
      onConnectionChange: () => () => {},
      onResourceChanged: () => () => {},
      request: async <T>(method: string, params: unknown) => {
        if (method === 'fs.read') {
          throw Object.assign(new Error('ENOENT: no such file'), { code: 'NOT_FOUND' });
        }
        if (mode === 'absent') {
          throw Object.assign(new Error('Run no longer owns this slot workspace'), {
            code: 'RESOURCE_OBSERVATION_UNAVAILABLE',
          });
        }
        const query = resourceQuery(
          method as 'fs.list' | 'git.status',
          params,
          'slot-owner-mutations',
        );
        const data =
          method === 'fs.list'
            ? { entries: [{ name: 'README.md', path: 'README.md', type: 'file' }] }
            : { branch: 'main', headSha: 'abc123', ahead: 0, behind: 0, changes: [] };
        return {
          data,
          resourceState: {
            epoch: 'slot-mutations',
            dependencies: query.dependencies.map((key) => ({ key, revision: 1 })),
          },
        } as ResourceReadResult<T>;
      },
    };
    const ownedCache = createGatewayResourceCache({ transport });
    liveResourceCache = ownedCache;
    resourceWorkspaceKey = 'slot-owner-mutations';
    const host = new FakeControllerHost();
    const view = Object.create(SlotViewState.prototype) as View;
    Object.assign(view, { requestUpdate: () => undefined });
    Object.assign(view, {
      slotId: 'macwork-coredev-1',
      fileEntries: [],
      _recoveryEpoch: 1,
      _linkedRun: { id: 'completed-run-3', slotId: 'macwork-coredev-1' },
      _showIgnored: true,
      _wsLoading: false,
      _wsError: '',
      _recoveryPhase: 'live' as 'live' | 'stale' | 'rehydrating' | 'error',
      _recoveryMessage: '',
      _manualToggling: false,
      _slotActions: [
        {
          id: 'stop-browser',
          label: 'Stop Browser',
          placement: 'slot-header',
          style: 'danger',
          mode: 'run',
          refresh: [],
        },
      ],
      _runningSlotActionIds: [] as string[],
      _liveEntries: [],
      _liveGitData: null,
      _liveFileContents: new Map(),
      _liveFileHashes: new Map(),
      _liveDiffContents: new Map(),
      _pinnedFolder: '',
      _loadFileIndex: () => {},
      _restoreTabs: async () => {},
      _restoreHistoryFromUrl: () => {},
      _autoPinTaskFolder: () => {},
      _detectPR: async () => {},
      _loadBranchDiff: () => {},
      _loadPinnedEntries: () => {},
      _confirmAction: () => assert.fail('Mutation must be blocked before confirmation'),
    });
    const reads = new WorkspaceReads(
      host,
      () => {},
      () => view._linkedRun?.id,
    );
    Object.assign(view, {
      _workspaceReads: reads,
      _teardownLive: () => teardownSlotViewLive(view),
    });
    host.connect();
    t.after(async () => {
      host.disconnect();
      await ownedCache.dispose();
      liveResourceCache = undefined;
      resourceWorkspaceKey = undefined;
    });

    await initSlotViewLive(view, 1);

    assert.equal(view._isRecoveryBlocked, false);
    assert.equal(view._coreWorkspaceReadsReady, false);
    assert.equal(view._isMutationBlocked, true);
    await toggleSlotViewManualMode(view, true);
    runConfiguredSlotViewAction(view, 'stop-browser');
    assert.equal(requests.length, 0, 'No slot mutation RPC may fire while core reads are absent');

    // Once core reads (FS_LIST + GIT_STATUS) recover, an unrelated ENOENT FS_READ must not block slot controls.
    mode = 'ready';
    await view._workspaceReads.retry();
    assert.equal(view._coreWorkspaceReadsReady, true);
    assert.equal(view._isMutationBlocked, false);

    await assert.rejects(
      view._workspaceReads.read('fs.read', { slotId: view.slotId, path: 'deleted.ts' }, () => {}),
      /ENOENT/,
    );
    assert.equal(view._workspaceReads.ready, false);
    assert.equal(view._coreWorkspaceReadsReady, true);
    assert.equal(view._isMutationBlocked, false);
  },
);

test('reading the shown tabs preserves ?file= selection on expected read absence and hydrates later', async (t) => {
  const { loadShownSlotViewTabs } = await import('./slot-view-tab-content.js');
  const { slotFileTab } = await import('./slot-view-tabs.js');
  const { WorkspaceReadUnavailableError } = await import('../workspace/workspace-reads.js');
  const { branchDiffKey } = await import('./slot-view-model.js');
  gateway.connectionState = 'connected';
  gateway.connectionEpoch = 1;

  // 1) Branch diff deep link
  const branchView = makeView();
  branchView._linkedRun = null;
  let applyBranchDiff!: (value: { diff: string }) => void;
  t.mock.method(
    branchView._workspaceReads,
    'read',
    (_method: string, _params: unknown, apply: (value: { diff: string }) => void) => {
      applyBranchDiff = apply;
      return Promise.reject(
        new WorkspaceReadUnavailableError('The local file watches are still arming.'),
      );
    },
  );
  const key = branchDiffKey('a'.repeat(40), 'b'.repeat(40), 'src/proof.ts');
  branchView._workbench.open(slotFileTab(key));
  await loadShownSlotViewTabs(branchView);
  assert.equal(branchView._activeFile, key);
  assert.equal(branchView._liveDiffContents.size, 0, 'No error text painted into diff contents');
  applyBranchDiff({ diff: '+hydrated diff' });
  assert.equal(branchView._liveDiffContents.get(key), '+hydrated diff');

  // 2) Plain file deep link
  const fileView = makeView();
  let applyFile!: (value: { content: string; hash: string }) => void;
  Object.assign(fileView._workspaceReads, {
    read: (
      _method: string,
      _params: unknown,
      apply: (value: { content: string; hash: string }) => void,
    ) => {
      applyFile = apply;
      return Promise.reject(
        new WorkspaceReadUnavailableError('The local file watches are still arming.'),
      );
    },
    stateOf: () => ({
      status: 'error',
      error: {
        code: 'RESOURCE_OBSERVATION_UNAVAILABLE',
        message: 'The local file watches are still arming.',
      },
    }),
  });
  fileView._workbench.open(slotFileTab('src/deep.ts'));
  await loadShownSlotViewTabs(fileView);
  assert.equal(fileView._activeFile, 'src/deep.ts');
  assert.deepEqual(fileView._openFiles, [{ path: 'src/deep.ts', type: 'file', pinned: true }]);
  assert.equal(fileView._liveFileContents.size, 0);
  applyFile({ content: 'export const ok = true;\n', hash: 'h-deep' });
  assert.equal(fileView._liveFileContents.get('src/deep.ts'), 'export const ok = true;\n');

  // 3) Deep-linked branch diff that recovers empty falls back to GIT_SHOW source and flips tab to file
  const emptyBranchView = makeView();
  emptyBranchView._linkedRun = null;
  let applyEmptyBranchDiff!: (value: { diff: string }) => void;
  const emptyKey = branchDiffKey('c'.repeat(40), 'd'.repeat(40), 'src/added.ts');
  Object.assign(emptyBranchView._workspaceReads, {
    owns: () => true,
    stateOf: () => undefined,
    read: async (
      method: string,
      _params: unknown,
      apply: (value: { diff?: string; content?: string }) => void,
    ) => {
      if (method === 'git.diff') {
        applyEmptyBranchDiff = apply as typeof applyEmptyBranchDiff;
        throw new WorkspaceReadUnavailableError('The local file watches are still arming.');
      }
      const value = { content: 'added file content\n' };
      apply(value);
      return value;
    },
  });
  emptyBranchView._workbench.open(slotFileTab(emptyKey));
  await loadShownSlotViewTabs(emptyBranchView);
  assert.equal(emptyBranchView._openFiles[0]?.type, 'diff');
  applyEmptyBranchDiff({ diff: '' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(emptyBranchView._liveFileContents.get(emptyKey), 'added file content\n');
  assert.equal(emptyBranchView._openFiles[0]?.type, 'file');
  assert.equal(emptyBranchView._activeFile, emptyKey);
});
