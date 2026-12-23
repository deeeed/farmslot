import assert from 'node:assert/strict';
import test from 'node:test';

import { navigateHash } from '../../utils/url-state.js';

import { slotItem, slotTool } from './slot-view-tabs.js';
import {
  getSlotViewHashParam,
  isSlotViewHashForSlot,
  requestedRecipeEvidenceModeFromHash,
  requestedRecipeViewerModeFromHash,
  requestedRunFromHash,
  slotViewHash,
  slotViewHashNamesDrawer,
} from './slot-view-url-state.js';

test('getSlotViewHashParam reads URL encoded slot-view state', () => {
  const hash = '#slot/demo?file=src%2Findex.ts&resource=ios%20sim&runId=abc123';

  assert.equal(getSlotViewHashParam('file', hash), 'src/index.ts');
  assert.equal(requestedRunFromHash(hash), 'abc123');
  assert.equal(getSlotViewHashParam('missing', hash), null);
});

test('F414 a slot refresh retains shell URL choices without retaining another slot selection', (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const previousHistory = Object.getOwnPropertyDescriptor(globalThis, 'history');
  const location = { hash: '#slot/demo?panels=sidebar&sidebarWidth=320&file=old.ts' };
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: location,
  });
  Object.defineProperty(globalThis, 'history', {
    configurable: true,
    value: {
      replaceState(_state: unknown, _title: string, hash: string) {
        location.hash = hash;
      },
    },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'location', previous);
    else Reflect.deleteProperty(globalThis, 'location');
    if (previousHistory) Object.defineProperty(globalThis, 'history', previousHistory);
    else Reflect.deleteProperty(globalThis, 'history');
  });
  navigateHash(slotViewHash({ slotId: 'demo', runId: 'run-1' }), 'replace');
  assert.equal(location.hash, '#slot/demo?runId=run-1&panels=sidebar&sidebarWidth=320');
});

test('recipe viewer modes are constrained to supported values', () => {
  assert.equal(requestedRecipeEvidenceModeFromHash('#slot/demo?recipeEvidenceMode=node'), 'node');
  assert.equal(requestedRecipeEvidenceModeFromHash('#slot/demo?recipeEvidenceMode=bad'), null);
  assert.equal(requestedRecipeViewerModeFromHash('#slot/demo?recipeViewerMode=compare'), 'compare');
  assert.equal(requestedRecipeViewerModeFromHash('#slot/demo?recipeViewerMode=bad'), 'single');
  assert.equal(slotViewHashNamesDrawer('#slot/demo?reviewDrawer=recipe'), true);
  assert.equal(slotViewHashNamesDrawer('#slot/demo?reviewDrawer=primary'), false);
});

test('slot view hash writer centralizes active view state', () => {
  assert.equal(
    slotViewHash({
      slotId: 'demo',
      runId: 'run-1',
      shown: [slotItem('file', 'src/index.ts'), slotTool('info')],
      workbench: 'split',
      recipeNode: 'ac1',
      recipeEvidenceMode: 'node',
      recipeViewerOpen: true,
      recipeViewerMode: 'compare',
      recipeViewerPair: 2,
      historyOpen: true,
      historyRun: 'run-0',
    }),
    '#slot/demo?runId=run-1&workbench=split&file=src%2Findex.ts&activity=info&recipeNode=ac1&recipeEvidenceMode=node&recipeViewer=1&recipeViewerMode=compare&recipeViewerPair=2&history=1&historyRun=run-0',
  );
  assert.equal(isSlotViewHashForSlot('demo', '#slot/demo?file=a'), true);
  assert.equal(isSlotViewHashForSlot('other', '#slot/demo?file=a'), false);
  assert.equal(isSlotViewHashForSlot('demo', '#slot/demo/workspace?file=a'), true);
  assert.equal(isSlotViewHashForSlot('demo', '#runs?run=example'), false);
});

test('host terminal choice survives slot links without changing the selected worker', () => {
  const selection = {
    slotId: 'proof-slot',
    runId: 'proof-run',
    contextId: 'proof-worker',
    shown: [slotTool('host-terminal')],
  };
  const hash = slotViewHash(selection);
  assert.equal(getSlotViewHashParam('session', hash), 'host');
  assert.equal(getSlotViewHashParam('contextId', hash), 'proof-worker');
  assert.equal(getSlotViewHashParam('runId', hash), 'proof-run');
  assert.equal(getSlotViewHashParam('session', slotViewHash({ ...selection, shown: [] })), null);
});
