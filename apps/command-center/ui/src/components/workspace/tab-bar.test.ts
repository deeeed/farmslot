import assert from 'node:assert/strict';
import { test } from 'node:test';

import { litText } from '../../testing/lit-text.js';

import {
  closeRecentWorkspaceTab,
  MAX_RECENT_WORKSPACE_TABS,
  recordRecentWorkspaceTab,
  TabBar,
} from './tab-bar.js';

function createTabBar(): TabBar {
  const bar = Object.create(TabBar.prototype) as TabBar;
  bar.requestUpdate = () => undefined;
  return bar;
}

test('TabBar renders full-path tooltips, disambiguates duplicate basenames, and wires testids', () => {
  const bar = createTabBar();
  bar.tabs = [
    { path: 'src/a/index.ts', type: 'file', pinned: true },
    { path: 'src/b/index.ts', type: 'diff', pinned: false },
    { path: 'README.md', type: 'file', pinned: true },
  ];
  bar.activeTab = 'src/b/index.ts';

  const rendered = litText(bar.render());
  assert.match(rendered, /data-testid="workspace-open-tab"/);
  assert.match(rendered, /data-testid="workspace-tab-close"/);
  assert.match(rendered, /title=src\/a\/index\.ts/);
  assert.match(rendered, /title=src\/b\/index\.ts/);
  assert.match(rendered, /a\/index\.ts/);
  assert.match(rendered, /b\/index\.ts/);
  assert.match(rendered, /README\.md/);
});

test('TabBar auxclick middle-button dispatches tab-close without affecting left/right buttons', () => {
  const bar = createTabBar();
  const closed: string[] = [];
  bar.dispatchEvent = ((event: Event) => {
    if (event.type === 'tab-close') {
      closed.push((event as CustomEvent<{ path: string }>).detail.path);
    }
    return true;
  }) as typeof bar.dispatchEvent;

  let prevented = false;
  let stopped = false;
  const fakeEvent = (
    button: number,
  ): Pick<MouseEvent, 'button' | 'preventDefault' | 'stopPropagation'> => ({
    button,
    preventDefault: () => {
      prevented = true;
    },
    stopPropagation: () => {
      stopped = true;
    },
  });

  Reflect.get(bar, '_auxClick').call(bar, 'src/a.ts', fakeEvent(0));
  assert.deepEqual(closed, []);
  assert.equal(prevented, false);

  Reflect.get(bar, '_auxClick').call(bar, 'src/a.ts', fakeEvent(1));
  assert.deepEqual(closed, ['src/a.ts']);
  assert.equal(prevented, true);
  assert.equal(stopped, true);
});

test('recent workspace tab helpers cap at 6 with LRU eviction and neighbor selection on close', () => {
  let tabs = [] as ReturnType<typeof recordRecentWorkspaceTab>;
  for (let i = 1; i <= MAX_RECENT_WORKSPACE_TABS; i++) {
    tabs = recordRecentWorkspaceTab(tabs, { path: `f${i}.ts`, display: 'source' }, i * 10);
  }
  assert.equal(tabs.length, 6);

  // Touch f1 so f2 becomes least recently used, then open f7 -> evicts f2.
  tabs = recordRecentWorkspaceTab(tabs, { path: 'f1.ts', display: 'diff' }, 100);
  tabs = recordRecentWorkspaceTab(tabs, { path: 'f7.ts', display: 'source' }, 110);
  assert.deepEqual(
    tabs.map((t) => t.path),
    ['f1.ts', 'f3.ts', 'f4.ts', 'f5.ts', 'f6.ts', 'f7.ts'],
  );

  const closedActive = closeRecentWorkspaceTab(tabs, 'f4.ts', 'f4.ts');
  assert.equal(closedActive.nextActive?.path, 'f5.ts');

  const closedInactive = closeRecentWorkspaceTab(closedActive.tabs, 'f7.ts', 'f5.ts');
  assert.equal(closedInactive.nextActive, undefined);
  assert.equal(closedInactive.tabs.length, 4);
});
