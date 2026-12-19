import assert from 'node:assert/strict';
import test, { before, mock } from 'node:test';

import React, { act, memo } from 'react';
import { createRoot } from 'react-dom/client';

import { installMinimalDom } from './minimal-dom.fixtures';

let params: Record<string, string | string[] | undefined> = {};
const toggles = new Map<string, (next: boolean) => void>();
const renderCounts = new Map<string, number>();

mock.module('react-native', {
  namedExports: {
    Platform: { OS: 'ios' },
  },
});
mock.module('expo-router', {
  namedExports: {
    useIsFocused: () => true,
    useLocalSearchParams: () => params,
    useSegments: () => ['native'],
    useRouter: () => ({ push() {} }),
    useNavigation: () => ({
      setParams(patch: Record<string, string | string[] | undefined>) {
        for (const [key, value] of Object.entries(patch)) {
          if (value === undefined) delete params[key];
          else params[key] = value;
        }
      },
    }),
  },
});
mock.module('./view-state-filters', {
  namedExports: { bindViewStateFilters: () => () => {} },
});

let ViewStateProvider: typeof import('./view-state').ViewStateProvider;
let useViewToggle: typeof import('./view-state').useViewToggle;

before(async () => {
  const mod = await import('./view-state');
  ViewStateProvider = mod.ViewStateProvider;
  useViewToggle = mod.useViewToggle;
});

test('toggling one useViewToggle card re-renders only that card, not sibling cards', async (t) => {
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  t.after(() => {
    act(() => root.unmount());
    dom.restore();
  });

  const Card = memo(function Card({ id }: { id: string }) {
    renderCounts.set(id, (renderCounts.get(id) ?? 0) + 1);
    const [open, setOpen] = useViewToggle(`card:${id}`);
    toggles.set(id, (next) => setOpen(next));
    return React.createElement('div', null, `${id}:${String(open)}`);
  });

  params = {};
  renderCounts.clear();
  toggles.clear();

  act(() => {
    root.render(
      React.createElement(
        ViewStateProvider,
        null,
        Array.from({ length: 50 }, (_, i) => React.createElement(Card, { key: i, id: `c${i}` })),
      ),
    );
  });
  for (let i = 0; i < 50; i += 1) {
    assert.equal(renderCounts.get(`c${i}`), 1);
  }
  assert.ok((dom.container.textContent ?? '').includes('c17:false'));
  renderCounts.clear();

  act(() => {
    toggles.get('c17')!(true);
  });

  assert.equal(renderCounts.get('c17'), 1, 'toggled card must re-render once');
  const totalOtherRenders = [...renderCounts.entries()]
    .filter(([id]) => id !== 'c17')
    .reduce((sum, [, count]) => sum + count, 0);
  assert.equal(totalOtherRenders, 0, 'all 49 sibling cards must not re-render');
  assert.ok((dom.container.textContent ?? '').includes('c17:true'));
  assert.ok((dom.container.textContent ?? '').includes('c18:false'));
});
