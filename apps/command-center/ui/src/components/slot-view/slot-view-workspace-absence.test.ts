import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { Methods } from '@farmslot/protocol';
import {
  createGatewayResourceCache,
  type GatewayResourceCache,
  type ResourceCacheTransport,
  resourceQuery,
  type ResourceReadResult,
} from '@farmslot/protocol/client-cache';

import { FakeControllerHost } from '../../testing/fake-controller-host.js';
import { litBinding, litText } from '../../testing/lit-text.js';

const gateway = {
  connectionState: 'connected',
  connectionEpoch: 1,
  resourceConnectionId: 1,
  authenticatedConnection: { capabilities: { conditionalFileWrites: true } },
  request: async () => ({ ok: true }),
};
mock.module('../../gateway-client.js', { namedExports: { gateway } });

let liveResourceCache: GatewayResourceCache | undefined;
let resourceWorkspaceKey: string | undefined;
mock.module('../../resource-cache.js', {
  namedExports: {
    getEditorDraftScopeId: () => undefined,
    getResourceCache: () => liveResourceCache,
    getResourceNativeOwnerId: () => resourceWorkspaceKey,
    getResourceWorkspaceAccess: () => 'farm',
    getResourceWorkspaceKey: () => resourceWorkspaceKey,
    subscribeResourceCache: () => () => undefined,
  },
});

mock.module('../../state.js', {
  namedExports: {
    getState: () => ({ fleetObservation: { status: 'ready' }, fleet: { slots: [] } }),
    isFleetCurrent: () => true,
    subscribe: () => () => undefined,
  },
});
mock.module('../chat/native-session-view.js', { namedExports: {} });
mock.module('../shared/hydrating-placeholder.js', { namedExports: {} });

const { WorkspaceReads } = await import('../workspace/workspace-reads.js');
const { slotViewWorkspaceReadRunId } = await import('./slot-view-linked-run-model.js');
const { initSlotViewLive, teardownSlotViewLive } = await import('./slot-view-live-effects.js');
const { renderSlotViewSidebarFiles, renderSlotViewSidebarSource } =
  await import('./slot-view-panel-renderers.js');
const { handleSlotViewHashChange, syncSlotViewUrlState } =
  await import('./slot-view-url-effects.js');
const { RUN_NO_LONGER_OWNS_WORKSPACE_MESSAGE } = await import('./slot-view-workspace-absence.js');

type PanelView = Parameters<typeof renderSlotViewSidebarFiles>[0];

function installMockLocation(t: import('node:test').TestContext, initialHash: string) {
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const previousHistory = Object.getOwnPropertyDescriptor(globalThis, 'history');
  const location = { hash: initialHash };
  const writes: string[] = [];
  Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
  Object.defineProperty(globalThis, 'history', {
    configurable: true,
    value: {
      replaceState: (_state: unknown, _title: string, hash: string) => {
        writes.push(hash);
        location.hash = hash;
      },
    },
  });
  t.after(() => {
    for (const [key, descriptor] of [
      ['location', previousLocation],
      ['history', previousHistory],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  return { location, writes };
}

function makeHarness(
  t: import('node:test').TestContext,
  options: {
    slotId?: string;
    runId?: string | null;
    branch?: string | null;
    request: ResourceCacheTransport['request'];
  },
) {
  gateway.connectionState = 'connected';
  gateway.connectionEpoch = 1;
  const owner = `owner-${Math.random().toString(36).slice(2)}`;
  const transport: ResourceCacheTransport = {
    getConnection: () => ({
      id: 1,
      connected: true,
      authMode: 'none',
      scope: { gatewayUrl: `ws://${owner}.test` },
      capabilities: {
        httpBearerAuth: true,
        voiceInstructionFormatting: false,
        resourceChanges: {
          version: 1,
          epoch: owner,
          versionLists: false,
          observedReads: 1,
          workspaceReads: 1,
        },
      },
    }),
    resynchronize() {},
    onConnectionChange: () => () => {},
    onResourceChanged: () => () => {},
    request: options.request,
  };
  const cache = createGatewayResourceCache({ transport });
  liveResourceCache = cache;
  resourceWorkspaceKey = owner;
  const host = new FakeControllerHost();
  const slotId = options.slotId ?? 'slot-alpha';

  const view = {
    slotId,
    isConnected: true,
    _isLive: true,
    _showIgnored: true,
    _wsLoading: false,
    _wsError: '',
    _recoveryEpoch: 1,
    _recoveryPhase: 'live' as 'live' | 'stale' | 'rehydrating' | 'error',
    _recoveryMessage: '',
    _linkedRun: options.runId ? { id: options.runId, slotId } : null,
    _unpinnedWorkspaceRunId: null as string | null,
    _slot: options.branch !== undefined ? { slot: slotId, branch: options.branch } : null,
    _liveEntries: [] as Array<{ name: string; path: string; type: 'file' | 'directory' }>,
    _liveGitData: null as {
      branch: string;
      headSha?: string;
      ahead: number;
      behind: number;
      changes: Array<{ path: string; status: string }>;
    } | null,
    _liveFileContents: new Map<string, string>(),
    _liveFileHashes: new Map<string, string | undefined>(),
    _liveDiffContents: new Map<string, string>(),
    _branchDiffFiles: [],
    _branchDiffTestPatterns: null,
    _branchDiffError: null,
    _branchDiffBase: 'main',
    _openFiles: [],
    _activeFile: '',
    _pinnedFolder: '',
    _sidebarOpen: true,
    _activity: 'explorer' as const,
    _loadFileIndex: () => {},
    _restoreFileFromUrl: async () => {},
    _restoreHistoryFromUrl: () => {},
    _autoPinTaskFolder: () => {},
    _detectPR: async () => {},
    _loadBranchDiff: () => {},
    _loadPinnedEntries: () => {},
    _reloadTree: async () => {},
    _refreshLinkedRun: async () => null,
    _beginLiveRecovery: async () => {
      await initSlotViewLive(view as unknown as PanelView, 1);
    },
    get _entries() {
      return this._liveEntries;
    },
    get _git() {
      return this._liveGitData;
    },
    get _gitStatusMap() {
      return new Map<string, string>();
    },
  };

  const reads = new WorkspaceReads(
    host,
    () => {},
    () => slotViewWorkspaceReadRunId(view),
  );
  Object.assign(view, {
    _workspaceReads: reads,
    _teardownLive: () => teardownSlotViewLive(view as unknown as PanelView),
  });
  host.connect();
  t.after(async () => {
    host.disconnect();
    await cache.dispose();
    liveResourceCache = undefined;
    resourceWorkspaceKey = undefined;
  });

  return { view: view as unknown as PanelView, reads, owner };
}

test('released historical run renders calm notice and Show live slot files instead of No files / No git data', async (t) => {
  installMockLocation(t, '#slot/slot-alpha?runId=completed-run-123456&contextId=worker-1');
  const { view } = makeHarness(t, {
    runId: 'completed-run-123456',
    branch: 'main',
    request: async () => {
      throw Object.assign(new Error(RUN_NO_LONGER_OWNS_WORKSPACE_MESSAGE), {
        code: 'RESOURCE_OBSERVATION_UNAVAILABLE',
      });
    },
  });

  await initSlotViewLive(view, 1);

  const filesTpl = renderSlotViewSidebarFiles(view);
  const filesText = litText(filesTpl);
  assert.doesNotMatch(filesText, /<file-tree/);
  assert.match(filesText, /Run complete released this slot/);
  assert.match(filesText, /The slot checkout is now on main\./);
  assert.match(filesText, /Show live slot files/);

  const sourceTpl = renderSlotViewSidebarSource(view);
  const sourceText = litText(sourceTpl);
  assert.doesNotMatch(sourceText, /No git data/);
  assert.match(sourceText, /Run complete released this slot/);
  assert.match(sourceText, /Show live slot files/);

  // Without a known slot branch, the notice explains why retired run files are hidden.
  view._slot = null;
  const fallbackText = litText(renderSlotViewSidebarFiles(view));
  assert.match(
    fallbackText,
    /Files are hidden so retired run context stays separate from the current checkout\./,
  );
});

test('clicking Show live slot files unpins the linked run, clears URL ?runId=, and reloads live checkout files', async (t) => {
  const { location } = installMockLocation(
    t,
    '#slot/slot-alpha?runId=completed-run-9999&contextId=primary&activity=info',
  );
  const seenRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
  let owner = '';
  const harness = makeHarness(t, {
    runId: 'completed-run-9999',
    branch: 'main',
    request: async <T>(method: string, params: unknown) => {
      const record = (params ?? {}) as Record<string, unknown>;
      seenRequests.push({ method, params: record });
      if (record.runId) {
        throw Object.assign(new Error(RUN_NO_LONGER_OWNS_WORKSPACE_MESSAGE), {
          code: 'RESOURCE_OBSERVATION_UNAVAILABLE',
        });
      }
      const query = resourceQuery(method as 'fs.list' | 'git.status', params, owner);
      const data =
        method === Methods.FS_LIST
          ? { entries: [{ name: 'package.json', path: 'package.json', type: 'file' }] }
          : { branch: 'main', headSha: 'deadbeef', ahead: 0, behind: 0, changes: [] };
      return {
        data,
        resourceState: {
          epoch: owner,
          dependencies: query.dependencies.map((key) => ({ key, revision: 1 })),
        },
      } as ResourceReadResult<T>;
    },
  });
  owner = harness.owner;
  const { view } = harness;
  view._activity = 'info';

  // Even if RUN_FOR_SLOT falls back to the retired run on an idle slot, workspace reads stay unpinned.
  const retiredRun = view._linkedRun;
  let refreshed = 0;
  view._refreshLinkedRun = async () => {
    refreshed++;
    view._linkedRun = retiredRun;
    return null;
  };
  let recoveryDone!: Promise<void>;
  view._beginLiveRecovery = () => {
    recoveryDone = initSlotViewLive(view, 1);
    return recoveryDone;
  };

  await initSlotViewLive(view, 1);
  assert.equal(view._entries.length, 0);
  assert.equal(view._git, null);

  const filesTpl = renderSlotViewSidebarFiles(view);
  const clickHandler = litBinding(filesTpl, '@click=') as (() => void) | undefined;
  assert.equal(typeof clickHandler, 'function');

  clickHandler!();
  await recoveryDone;

  assert.equal(refreshed, 1);
  assert.equal(location.hash, '#slot/slot-alpha?activity=info');
  // Subsequent URL sync must not re-stamp the unpinned run id back into the hash.
  syncSlotViewUrlState(view);
  assert.equal(location.hash, '#slot/slot-alpha?activity=info');

  assert.equal(view._entries.length, 1);
  assert.equal(view._entries[0]?.path, 'package.json');
  assert.equal(view._liveGitData?.branch, 'main');
  assert.equal(
    seenRequests.some((r) => r.method === Methods.FS_LIST && r.params.runId === undefined),
    true,
  );
  assert.equal(
    seenRequests.some((r) => r.method === Methods.GIT_STATUS && r.params.runId === undefined),
    true,
  );

  // Rendering now shows the live <file-tree> and <git-changes> instead of the absence card.
  assert.match(litText(renderSlotViewSidebarFiles(view)), /<file-tree/);
  assert.match(litText(renderSlotViewSidebarSource(view)), /<git-changes/);

  // A new run assigned to the slot later resumes run-scoped workspace reads automatically.
  view._linkedRun = { id: 'active-run-2', slotId: 'slot-alpha' } as PanelView['_linkedRun'];
  assert.equal(slotViewWorkspaceReadRunId(view), 'active-run-2');
});

test('other WorkspaceReadUnavailableError messages render the exact absence reason and Retry button', async (t) => {
  installMockLocation(t, '#slot/slot-alpha');
  let mode: 'arming' | 'ready' = 'arming';
  let owner = '';
  const harness = makeHarness(t, {
    runId: null,
    branch: 'main',
    request: async <T>(method: string, params: unknown) => {
      if (mode === 'arming') {
        throw Object.assign(new Error('The local file watches are still arming.'), {
          code: 'RESOURCE_OBSERVATION_UNAVAILABLE',
        });
      }
      const query = resourceQuery(method as 'fs.list' | 'git.status', params, owner);
      const data =
        method === Methods.FS_LIST
          ? { entries: [{ name: 'README.md', path: 'README.md', type: 'file' }] }
          : { branch: 'main', headSha: 'abc123', ahead: 0, behind: 0, changes: [] };
      return {
        data,
        resourceState: {
          epoch: owner,
          dependencies: query.dependencies.map((key) => ({ key, revision: 1 })),
        },
      } as ResourceReadResult<T>;
    },
  });
  owner = harness.owner;
  const { view } = harness;

  await initSlotViewLive(view, 1);

  const filesTpl = renderSlotViewSidebarFiles(view);
  const filesText = litText(filesTpl);
  assert.doesNotMatch(filesText, /<file-tree/);
  assert.match(filesText, /The local file watches are still arming\./);
  assert.match(filesText, /Retry/);

  const sourceText = litText(renderSlotViewSidebarSource(view));
  assert.doesNotMatch(sourceText, /No git data/);
  assert.match(sourceText, /The local file watches are still arming\./);
  assert.match(sourceText, /Retry/);

  // Clicking Retry invokes _workspaceReads.retry() and recovers into <file-tree>.
  mode = 'ready';
  const retryHandler = litBinding(filesTpl, '@click=') as (() => void) | undefined;
  assert.equal(typeof retryHandler, 'function');
  const retrySpy = t.mock.method(view._workspaceReads, 'retry');
  retryHandler!();
  assert.equal(retrySpy.mock.callCount(), 1);
  await retrySpy.mock.calls[0].result;
  assert.equal(view._entries.length, 1);
  assert.match(litText(renderSlotViewSidebarFiles(view)), /<file-tree/);
});

test('genuine empty directory from a ready fs.list still renders file-tree (No files)', async (t) => {
  installMockLocation(t, '#slot/slot-alpha');
  let owner = '';
  const harness = makeHarness(t, {
    runId: null,
    branch: 'main',
    request: async <T>(method: string, params: unknown) => {
      const query = resourceQuery(method as 'fs.list' | 'git.status', params, owner);
      const data =
        method === Methods.FS_LIST
          ? { entries: [] }
          : { branch: 'main', headSha: 'abc123', ahead: 0, behind: 0, changes: [] };
      return {
        data,
        resourceState: {
          epoch: owner,
          dependencies: query.dependencies.map((key) => ({ key, revision: 1 })),
        },
      } as ResourceReadResult<T>;
    },
  });
  owner = harness.owner;
  const { view } = harness;

  await initSlotViewLive(view, 1);

  assert.equal(view._entries.length, 0);
  const filesTpl = renderSlotViewSidebarFiles(view);
  const filesText = litText(filesTpl);
  assert.match(filesText, /<file-tree/);
  assert.doesNotMatch(filesText, /released this slot/);
  assert.doesNotMatch(filesText, /Retry/);
});

test('navigating back to ?runId= clears the unpinned workspace override and reloads run-scoped reads', (t) => {
  const { location } = installMockLocation(t, '#slot/slot-alpha?runId=completed-run-9999');
  let cleared = 0;
  let recovered = 0;
  let refreshed = 0;
  const view = {
    slotId: 'slot-alpha',
    isConnected: true,
    _isLive: true,
    _fileUrlReady: true,
    _activity: 'explorer' as const,
    _sidebarOpen: true,
    _historyOpen: false,
    _historyRunId: '',
    _reviewPanelOpen: true,
    _openFiles: [],
    _activeFile: '',
    _activeResourceId: '',
    _resourcePanelOpen: false,
    _urlOpenedPanels: new Set(),
    _linkedRun: { id: 'completed-run-9999', slotId: 'slot-alpha', status: 'done' },
    _unpinnedWorkspaceRunId: 'completed-run-9999',
    _workspaceReads: {
      clear: () => {
        cleared++;
      },
    },
    _saveLayout: () => {},
    _refreshLinkedRun: async () => {
      refreshed++;
      return 'done';
    },
    _beginLiveRecovery: async () => {
      recovered++;
    },
  };

  assert.equal(slotViewWorkspaceReadRunId(view), undefined);
  location.hash = '#slot/slot-alpha?runId=completed-run-9999';
  handleSlotViewHashChange(view as unknown as Parameters<typeof handleSlotViewHashChange>[0]);

  assert.equal(view._unpinnedWorkspaceRunId, null);
  assert.equal(slotViewWorkspaceReadRunId(view), 'completed-run-9999');
  assert.equal(cleared, 1);
  assert.equal(recovered, 1);
  assert.equal(refreshed, 1);
});
