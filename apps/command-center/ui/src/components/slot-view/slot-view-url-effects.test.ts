import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { RecipeRunArtifactGroup } from '@farmslot/protocol';

import type {
  SlotViewActivityTarget,
  SlotViewHashChangeTarget,
  SlotViewUrlSyncTarget,
} from './slot-view-url-effects.js';

mock.module('../../gateway-client.js', { namedExports: { gateway: {} } });
mock.module('./slot-view-live-effects.js', {
  namedExports: { loadSlotViewGitFileContent: () => Promise.resolve() },
});
const { handleSlotViewHashChange, restoreSlotViewActivityFromUrl, syncSlotViewUrlState } =
  await import('./slot-view-url-effects.js');

const recipeRun: RecipeRunArtifactGroup = {
  id: 'r',
  label: 'r',
  groupKind: 'live-run',
  promoted: false,
  status: 'pass',
  source: 'recipe-run-artifacts',
  recipeRunId: 'r',
  artifactRoot: null,
  artifactManifest: null,
  recipeJson: null,
  recipeQualityArtifact: null,
  qualityReport: null,
  workerLearnings: null,
  isStale: false,
  selectionReason: 'latest-run',
};

test('late slot work cannot overwrite another route or a replacement view', (t) => {
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const previousHistory = Object.getOwnPropertyDescriptor(globalThis, 'history');
  const location = { hash: '#runs?run=new-run' };
  const writes: string[] = [];
  const writtenParams = () => new URLSearchParams(writes.at(-1)?.split('?')[1]);
  Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
  Object.defineProperty(globalThis, 'history', {
    configurable: true,
    value: { replaceState: (_state: unknown, _title: string, hash: string) => writes.push(hash) },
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
  const view: SlotViewUrlSyncTarget = {
    slotId: 'runner-1',
    isConnected: true,
    _activeFile: 'new.ts',
  };
  syncSlotViewUrlState(view);
  assert.deepEqual(writes, []);
  location.hash = '#slot/runner-2';
  syncSlotViewUrlState(view);
  assert.deepEqual(writes, []);
  location.hash = '#slot/runner-1';
  syncSlotViewUrlState({ ...view, isConnected: false });
  assert.deepEqual(writes, []);
  syncSlotViewUrlState(view);
  assert.deepEqual(writes, ['#slot/runner-1?file=new.ts']);
  location.hash = '#slot/runner-1/workspace';
  syncSlotViewUrlState(view);
  assert.equal(writes.at(-1), '#slot/runner-1?file=new.ts');
  assert.equal(writes.length, 2);
  location.hash = '#slot/runner-1?session=host&contextId=native-worker';
  syncSlotViewUrlState(view);
  assert.equal(writtenParams().get('session'), 'host');
  assert.equal(writtenParams().get('contextId'), 'native-worker');

  // A recipe link holds until its run's recipes load; then the selection decides.
  const recipe = 'recipeRun=r&recipeNode=n7&recipeEvidenceMode=node&recipeArtifact=a.png';
  location.hash = `#slot/runner-1?${recipe}`;
  const drawer = { slotId: 'runner-1', isConnected: true, _reviewPanelOpen: true };
  writes.length = 0;
  syncSlotViewUrlState({ ...drawer, _recipeRuns: [] });
  assert.deepEqual(writes, []);
  syncSlotViewUrlState({ ...drawer, _recipeRuns: [recipeRun], _selectedRecipeRunId: 'r' });
  assert.deepEqual(writes, ['#slot/runner-1?recipeRun=r']);
});

test('slot-view ?tab=diff restores Branch Changes without eager diff load and resets cleanly on Back', (t) => {
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const previousHistory = Object.getOwnPropertyDescriptor(globalThis, 'history');
  const location = { hash: '#slot/runner-1?tab=diff' };
  const writes: string[] = [];
  Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
  Object.defineProperty(globalThis, 'history', {
    configurable: true,
    value: { replaceState: (_state: unknown, _title: string, hash: string) => writes.push(hash) },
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

  let loadedBranchDiff = false;
  const view: SlotViewActivityTarget &
    SlotViewUrlSyncTarget & { _loadBranchDiff: () => Promise<void> } = {
    slotId: 'runner-1',
    isConnected: true,
    _activity: 'explorer',
    _sidebarOpen: false,
    _loadBranchDiff: () => {
      loadedBranchDiff = true;
      return Promise.resolve();
    },
  };

  restoreSlotViewActivityFromUrl(view);
  assert.equal(view._activity, 'changes');
  assert.equal(view._sidebarOpen, true);
  // PR base detection in initSlotViewLive owns calling _loadBranchDiff; URL restore must not load prematurely.
  assert.equal(loadedBranchDiff, false);

  // While on Branch Changes, URL sync retains ?tab=diff.
  location.hash = '#slot/runner-1?file=a.ts';
  syncSlotViewUrlState(view);
  assert.equal(writes.at(-1), '#slot/runner-1?tab=diff');

  // Navigating Back (or switching to a bare slot URL) restores the pre-override activity so ?tab=diff is not re-stamped.
  location.hash = '#slot/runner-1';
  restoreSlotViewActivityFromUrl(view);
  assert.equal(view._activity, 'explorer');
  assert.equal(view._sidebarOpen, false);
  writes.length = 0;
  syncSlotViewUrlState(view);
  assert.deepEqual(writes, []);

  // Reloading a bare #slot/<id> with a saved Source Control sidebar preserves `source` instead of resetting it.
  const sourceView: SlotViewActivityTarget & SlotViewUrlSyncTarget = {
    slotId: 'runner-1',
    isConnected: true,
    _activity: 'source',
    _sidebarOpen: true,
  };
  location.hash = '#slot/runner-1';
  restoreSlotViewActivityFromUrl(sourceView);
  assert.equal(sourceView._activity, 'source');
  assert.equal(sourceView._sidebarOpen, true);

  // Deep-linking to ?tab=diff from saved `source` and navigating Back restores `source`.
  location.hash = '#slot/runner-1?tab=diff';
  restoreSlotViewActivityFromUrl(sourceView);
  assert.equal(sourceView._activity, 'changes');
  location.hash = '#slot/runner-1';
  restoreSlotViewActivityFromUrl(sourceView);
  assert.equal(sourceView._activity, 'source');
  assert.equal(sourceView._sidebarOpen, true);

  // Hashchange updates ?tab=diff and Back even while initial file hydration (_fileUrlReady === false) is still pending.
  const pendingHydrationView: SlotViewHashChangeTarget = {
    slotId: 'runner-1',
    isConnected: true,
    _fileUrlReady: false,
    _activity: 'source',
    _sidebarOpen: true,
    _historyOpen: false,
    _historyRunId: '',
  };
  location.hash = '#slot/runner-1?tab=diff&history=1&historyRun=run-1';
  handleSlotViewHashChange(pendingHydrationView);
  assert.equal(pendingHydrationView._activity, 'changes');
  assert.equal(pendingHydrationView._sidebarOpen, true);
  assert.equal(pendingHydrationView._historyOpen, true);
  assert.equal(pendingHydrationView._historyRunId, 'run-1');

  location.hash = '#slot/runner-1';
  handleSlotViewHashChange(pendingHydrationView);
  assert.equal(pendingHydrationView._activity, 'source');
  assert.equal(pendingHydrationView._sidebarOpen, true);
  assert.equal(pendingHydrationView._historyOpen, false);
  assert.equal(pendingHydrationView._historyRunId, '');
});
