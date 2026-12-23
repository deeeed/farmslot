import assert from 'node:assert/strict';
import { test } from 'node:test';

import { slotLinkTabs } from './slot-view-link-model.js';
import { branchDiffKey } from './slot-view-model.js';
import { slotItem, slotTabsFromParams, slotTool, writeSlotTabParams } from './slot-view-tabs.js';

const read = (query: string) => slotTabsFromParams(new URLSearchParams(query));
const written = (tabs: Parameters<typeof writeSlotTabParams>[1]) => {
  const params = new URLSearchParams();
  writeSlotTabParams(params, tabs);
  return params.toString();
};

test('every tab an address can name reads back from it', () => {
  const frozen = branchDiffKey('a'.repeat(40), 'b'.repeat(40), 'src/a.ts');
  for (const tab of [
    slotItem('file', 'src/a.ts'),
    slotItem('diff', frozen),
    slotItem('device', 'ios-sim'),
    slotItem('drop', 'notes'),
    slotItem('run-step', 'monitor'),
    slotTool('gate'),
    slotTool('branch'),
    slotTool('info'),
    slotTool('files'),
    slotTool('host-terminal'),
  ])
    assert.deepEqual(read(written([tab])), [tab], tab.kind);
  assert.deepEqual(read('runId=r&contextId=c'), []);
});

test('addresses from before the workbench still open what they named', () => {
  assert.deepEqual(read('tab=diff'), [slotTool('branch')]);
  assert.deepEqual(read('activity=changes'), [slotTool('branch')]);
  assert.deepEqual(read('reviewDrawer=primary'), [slotTool('gate')]);
  assert.deepEqual(read('tab=pr-preview&reviewDrawer=primary'), [slotTool('gate')]);
  assert.deepEqual(read('session=host'), [slotTool('host-terminal')]);
});

test('of two tabs that share a parameter the first is named', () => {
  assert.equal(
    written([slotItem('file', 'a.ts'), slotItem('file', 'b.ts'), slotTool('gate')]),
    'file=a.ts&tab=gate',
  );
});

test('a chat link opens a tab only for this slot and the run it shows', () => {
  const page = 'http://localhost:5174/#slot/s1';
  const tabs = (href: string) => slotLinkTabs(href, { slotId: 's1', runId: 'r1' }, page);
  assert.deepEqual(tabs('#run/r1?step=monitor'), [slotItem('run-step', 'monitor')]);
  assert.deepEqual(tabs('#slot/s1?resource=ios-sim'), [slotItem('device', 'ios-sim')]);
  assert.deepEqual(tabs('#slot/s1?runId=r1&file=a.ts'), [slotItem('file', 'a.ts')]);
  assert.deepEqual(tabs('http://localhost:5174/#slot/s1?tab=gate'), [slotTool('gate')]);
  // With filters or a resized sidebar, the shell adds them to every link that is clicked.
  const shell = 'projects=p&machines=m&sidebarWidth=300&panels=sidebar';
  assert.deepEqual(tabs(`#run/r1?step=monitor&${shell}`), [slotItem('run-step', 'monitor')]);
  assert.deepEqual(tabs(`#slot/s1?file=a.ts&${shell}`), [slotItem('file', 'a.ts')]);
  for (const elsewhere of [
    '#run/r2?step=monitor',
    '#run/r1',
    '#run/r1?step=monitor&artifact=x',
    '#slot/s2?file=a.ts',
    '#slot/s1',
    '#slot/s1?runId=r2&file=a.ts',
    '#slot/s1?file=a.ts&recipeRun=x',
    'https://example.org/#slot/s1?file=a.ts',
  ])
    assert.deepEqual(tabs(elsewhere), [], elsewhere);
});
