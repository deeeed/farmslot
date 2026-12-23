import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { slotItem, slotTool } from './slot-view-tabs.js';
import type { SlotViewHashChangeTarget, SlotViewUrlSyncTarget } from './slot-view-url-effects.js';

mock.module('../../gateway-client.js', { namedExports: { gateway: {} } });
mock.module('./slot-view-live-effects.js', {
  namedExports: {
    loadSlotViewDiffContent: () => Promise.resolve(),
    loadSlotViewFileContent: () => Promise.resolve(),
    loadSlotViewGitFileContent: () => Promise.resolve(),
  },
});
const { slotWorkbench } = await import('../../testing/slot-workbench.js');
const { handleSlotViewHashChange, syncSlotViewUrlState } =
  await import('./slot-view-url-effects.js');

/** The workbench of a slot the view has settled on, with what the address names. */
function shownWorkbench() {
  const workbench = slotWorkbench([], 'runner-1');
  workbench.hostUpdate();
  return workbench;
}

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
  const workbench = shownWorkbench();
  workbench.open(slotItem('file', 'new.ts'));
  const view: SlotViewUrlSyncTarget = {
    slotId: 'runner-1',
    isConnected: true,
    _workbench: workbench,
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
  location.hash = '#slot/runner-1?contextId=native-worker';
  workbench.open(slotTool('host-terminal'));
  syncSlotViewUrlState(view);
  assert.equal(writtenParams().get('session'), 'host');
  assert.equal(writtenParams().get('contextId'), 'native-worker');

  // A recipe link holds until its run's recipes load; then the selection decides.
  const recipe = 'recipeRun=r&recipeNode=n7&recipeEvidenceMode=node&recipeArtifact=a.png';
  location.hash = `#slot/runner-1?${recipe}`;
  const drawer = { slotId: 'runner-1', isConnected: true, _reviewPanelOpen: true };
  writes.length = 0;
  syncSlotViewUrlState({ ...drawer, _recipeRunsHydrated: false });
  assert.deepEqual(writes, []);
  syncSlotViewUrlState({ ...drawer, _recipeRunsHydrated: true, _selectedRecipeRunId: 'r' });
  assert.deepEqual(writes, ['#slot/runner-1?recipeRun=r']);
});

test('?tab=diff shows the Branch tab for that visit, also before the first files are read', (t) => {
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const previousHistory = Object.getOwnPropertyDescriptor(globalThis, 'history');
  const location = { hash: '#slot/runner-1' };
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
  const _workbench = shownWorkbench();
  _workbench.open(slotTool('changes'));
  const view: SlotViewHashChangeTarget = {
    slotId: 'runner-1',
    _slot: null,
    isConnected: true,
    _fileUrlReady: false,
    _workbench,
    _workbenchRunId: '',
    _historyOpen: false,
    _historyRunId: '',
  };
  const shown = () => _workbench.shown.map(({ kind }) => kind);

  location.hash = '#slot/runner-1?tab=diff&history=1&historyRun=run-1';
  handleSlotViewHashChange(view);
  assert.deepEqual(shown(), ['branch']);
  assert.deepEqual([view._historyOpen, view._historyRunId], [true, 'run-1']);
  // The address keeps naming the tab while it is on screen.
  location.hash = '#slot/runner-1?file=a.ts';
  syncSlotViewUrlState({ slotId: 'runner-1', isConnected: true, _workbench });
  assert.equal(writes.at(-1), '#slot/runner-1?tab=diff');

  // Back returns to what the operator had open.
  location.hash = '#slot/runner-1';
  handleSlotViewHashChange(view);
  assert.deepEqual(shown(), ['changes']);
  assert.deepEqual([view._historyOpen, view._historyRunId], [false, '']);
});
