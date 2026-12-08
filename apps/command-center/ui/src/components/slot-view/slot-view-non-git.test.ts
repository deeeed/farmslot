import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { SlotStatus } from '@farmslot/protocol';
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
const { renderSlotPreparePreconditionStrip } =
  await import('../shared/slot-prepare-precondition-strip.js');
const { SlotViewState } = await import('./slot-view-state.js');
const { initSlotViewLive, teardownSlotViewLive } = await import('./slot-view-live-effects.js');
const { renderSlotViewSidebarInfo } = await import('./slot-view-info-renderers.js');
const { renderSlotViewSidebarFiles, renderSlotViewSidebarSource } =
  await import('./slot-view-panel-renderers.js');
const { loadSlotViewFileIndex } = await import('./slot-view-search-effects.js');
const { renderFileSearchResults } = await import('./slot-view-source-renderers.js');

type LiveView = Parameters<typeof initSlotViewLive>[0];

function makeSlot(overrides: Partial<SlotStatus> = {}): SlotStatus {
  return {
    slot: 'local-scratch-1',
    machine: 'local',
    platform: 'terminal',
    project: 'scratch',
    branch: '',
    agent: 'codex',
    lifecycle: 'ready',
    enabled: true,
    health: { ssh: 'LOCAL', devserver: '-', cdp: '-', fixtures: '-' },
    ...overrides,
  } as SlotStatus;
}

test('non-git workspace completes live init ready, skips git-only RPCs, and renders calm Source Control while keeping file-tree usable', async (t) => {
  gateway.connectionState = 'connected';
  gateway.connectionEpoch = 1;
  const owner = `non-git-${Math.random().toString(36).slice(2)}`;
  const seenMethods: string[] = [];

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
    request: async <T>(method: string, params: unknown) => {
      seenMethods.push(method);
      const query = resourceQuery(method as 'fs.list' | 'git.status', params, owner);
      const data =
        method === Methods.FS_LIST
          ? { entries: [{ name: 'notes.md', path: 'notes.md', type: 'file' }] }
          : {
              branch: '',
              headSha: '',
              ahead: 0,
              behind: 0,
              changes: [],
              repository: false,
            };
      return {
        data,
        resourceState: {
          epoch: owner,
          dependencies: query.dependencies.map((key) => ({ key, revision: 1 })),
        },
      } as ResourceReadResult<T>;
    },
  };

  const cache = createGatewayResourceCache({ transport });
  liveResourceCache = cache;
  resourceWorkspaceKey = owner;
  const host = new FakeControllerHost();
  const fileIndexQueries: unknown[] = [];
  let detectPRCalls = 0;
  let loadBranchDiffCalls = 0;

  const view = Object.create(SlotViewState.prototype) as LiveView;
  Object.assign(view, {
    requestUpdate: () => undefined,
    slotId: 'local-scratch-1',
    fileEntries: [],
    gitData: null,
    _slot: makeSlot(),
    _checks: [],
    _linkedRun: null,
    _showIgnored: true,
    _wsLoading: false,
    _wsError: '',
    _recoveryEpoch: 1,
    _recoveryPhase: 'live',
    _recoveryMessage: '',
    _liveEntries: [],
    _liveGitData: null,
    _liveFileContents: new Map(),
    _liveFileHashes: new Map(),
    _liveDiffContents: new Map(),
    _openFiles: [],
    _activeFile: '',
    _pinnedFolder: '',
    _searchQuery: '',
    _fileIndex: [],
    _fileIndexQuery: {
      setQuery: (query: unknown) => {
        fileIndexQueries.push(query);
      },
      retry: async () => undefined,
    },
    _teardownLive: () => teardownSlotViewLive(view),
    _loadFileIndex: () => loadSlotViewFileIndex(view),
    _restoreFileFromUrl: async () => {},
    _restoreHistoryFromUrl: () => {},
    _autoPinTaskFolder: () => {},
    _detectPR: async () => {
      detectPRCalls += 1;
    },
    _loadBranchDiff: () => {
      loadBranchDiffCalls += 1;
    },
    _loadPinnedEntries: () => {},
    _resourceHealthItems: () => [],
  });
  const reads = new WorkspaceReads(host, () => {});
  Object.assign(view, { _workspaceReads: reads });
  host.connect();
  t.after(async () => {
    host.disconnect();
    await cache.dispose();
    liveResourceCache = undefined;
    resourceWorkspaceKey = undefined;
  });

  await initSlotViewLive(view, 1);

  assert.equal(view._wsError, '');
  assert.equal(view._recoveryPhase, 'live');
  assert.equal(view._coreWorkspaceReadsReady, true);
  assert.equal(view._isMutationBlocked, false);
  assert.equal(view._git?.repository, false);
  assert.equal(detectPRCalls, 0, '_detectPR is skipped on non-git workspaces');
  assert.equal(loadBranchDiffCalls, 0, '_loadBranchDiff is skipped on non-git workspaces');
  assert.deepEqual(
    fileIndexQueries,
    [undefined],
    'GIT_FILES query is cleared instead of sent on non-git workspaces',
  );
  assert.ok(!seenMethods.includes(Methods.GIT_FILES));
  assert.ok(!seenMethods.includes(Methods.GIT_BRANCH_DIFF));
  assert.ok(!seenMethods.includes(Methods.PR_FOR_SLOT));

  // Explorer keeps <file-tree> fully usable with actions enabled.
  const filesTemplate = renderSlotViewSidebarFiles(view);
  assert.ok(filesTemplate.strings.join('').includes('<file-tree'));
  assert.equal(litBinding(filesTemplate, '.actionsDisabled='), false);
  assert.deepEqual(litBinding(filesTemplate, '.entries='), [
    { name: 'notes.md', path: 'notes.md', type: 'file' },
  ]);

  // Source Control shows the calm non-git notice instead of <git-changes> or an error.
  const sourceTemplate = renderSlotViewSidebarSource(view);
  assert.ok(!sourceTemplate.strings.join('').includes('<git-changes'));
  assert.ok(sourceTemplate.strings.join('').includes('data-testid="workspace-non-git"'));
  assert.match(
    litText(sourceTemplate),
    /Not a git repository — file editing and browsing remain available\./,
  );

  // Quick file search status explains that git file index is unavailable rather than hanging on "Loading...".
  assert.match(litText(renderFileSearchResults(view)), /not a git repository/i);

  // Status strip and info panel show subtle "no git" instead of a broken/blank branch pill.
  const stripText = litText(
    renderSlotPreparePreconditionStrip({
      slot: view._slot,
      slotBranch: view._git?.branch ?? view._slot?.branch,
      isGitRepository: view._git?.repository !== false,
    }),
  );
  assert.match(stripText, /no git/);
  assert.doesNotMatch(stripText, /branch\s+unknown/i);
  assert.match(litText(renderSlotViewSidebarInfo(view)), /no git/);
});

test('normal git workspace still runs PR detection, branch diff, file index, and renders git-changes', async (t) => {
  gateway.connectionState = 'connected';
  gateway.connectionEpoch = 1;
  const owner = `git-repo-${Math.random().toString(36).slice(2)}`;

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
    request: async <T>(method: string, params: unknown) => {
      const query = resourceQuery(method as 'fs.list' | 'git.status', params, owner);
      const data =
        method === Methods.FS_LIST
          ? { entries: [{ name: 'index.ts', path: 'index.ts', type: 'file' }] }
          : { branch: 'feat/demo', headSha: 'abc123', ahead: 1, behind: 0, changes: [] };
      return {
        data,
        resourceState: {
          epoch: owner,
          dependencies: query.dependencies.map((key) => ({ key, revision: 1 })),
        },
      } as ResourceReadResult<T>;
    },
  };

  const cache = createGatewayResourceCache({ transport });
  liveResourceCache = cache;
  resourceWorkspaceKey = owner;
  const host = new FakeControllerHost();
  const fileIndexQueries: unknown[] = [];
  let detectPRCalls = 0;
  let loadBranchDiffCalls = 0;

  const view = Object.create(SlotViewState.prototype) as LiveView;
  Object.assign(view, {
    requestUpdate: () => undefined,
    slotId: 'git-slot-1',
    fileEntries: [],
    gitData: null,
    _slot: makeSlot({ slot: 'git-slot-1', branch: 'feat/demo' }),
    _linkedRun: null,
    _showIgnored: true,
    _wsLoading: false,
    _wsError: '',
    _recoveryEpoch: 1,
    _recoveryPhase: 'live',
    _recoveryMessage: '',
    _liveEntries: [],
    _liveGitData: null,
    _liveFileContents: new Map(),
    _liveFileHashes: new Map(),
    _liveDiffContents: new Map(),
    _branchDiffFiles: [],
    _branchDiffTestPatterns: null,
    _branchDiffError: null,
    _branchDiffBase: 'main',
    _openFiles: [],
    _activeFile: '',
    _pinnedFolder: '',
    _fileIndexQuery: {
      setQuery: (query: unknown) => {
        fileIndexQueries.push(query);
      },
      retry: async () => undefined,
    },
    _teardownLive: () => teardownSlotViewLive(view),
    _loadFileIndex: () => loadSlotViewFileIndex(view),
    _restoreFileFromUrl: async () => {},
    _restoreHistoryFromUrl: () => {},
    _autoPinTaskFolder: () => {},
    _detectPR: async () => {
      detectPRCalls += 1;
    },
    _loadBranchDiff: () => {
      loadBranchDiffCalls += 1;
    },
    _loadPinnedEntries: () => {},
  });
  const reads = new WorkspaceReads(host, () => {});
  Object.assign(view, { _workspaceReads: reads });
  host.connect();
  t.after(async () => {
    host.disconnect();
    await cache.dispose();
    liveResourceCache = undefined;
    resourceWorkspaceKey = undefined;
  });

  await initSlotViewLive(view, 1);

  assert.equal(view._coreWorkspaceReadsReady, true);
  assert.equal(view._git?.repository, undefined);
  assert.equal(detectPRCalls, 1);
  assert.equal(loadBranchDiffCalls, 1);
  assert.ok(fileIndexQueries[0], 'GIT_FILES query is bound for git repositories');

  const sourceTemplate = renderSlotViewSidebarSource(view);
  assert.ok(sourceTemplate.strings.join('').includes('<git-changes'));
});
