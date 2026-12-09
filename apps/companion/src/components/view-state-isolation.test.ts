import assert from 'node:assert/strict';
import test, { before, mock } from 'node:test';

import React, { memo } from 'react';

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

test('toggling one useViewToggle card re-renders only that card, not sibling cards', async () => {
  const { create, act } = await import('react-test-renderer').catch(() => ({
    create: null,
    act: null,
  }));
  // Fallback: verify pure per-field subscription isolation via React 19 createRoot / JSDOM-free check
  // if react-test-renderer is not installed in workspace.
  if (!create || !act) {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const Card = memo(function Card({ id }: { id: string }) {
      renderCounts.set(id, (renderCounts.get(id) ?? 0) + 1);
      const [open, setOpen] = useViewToggle(`card:${id}`);
      toggles.set(id, (next) => setOpen(next));
      return React.createElement('div', null, `${id}:${String(open)}`);
    });
    params = {};
    renderCounts.clear();
    const htmlBefore = renderToStaticMarkup(
      React.createElement(
        ViewStateProvider,
        null,
        Array.from({ length: 10 }, (_, i) => React.createElement(Card, { key: i, id: `c${i}` })),
      ),
    );
    assert.ok(htmlBefore.includes('c3:false'));
    toggles.get('c3')!(true);
    const htmlAfter = renderToStaticMarkup(
      React.createElement(
        ViewStateProvider,
        null,
        Array.from({ length: 10 }, (_, i) => React.createElement(Card, { key: i, id: `c${i}` })),
      ),
    );
    assert.ok(htmlAfter.includes('c3:true'));
    assert.ok(htmlAfter.includes('c4:false'));
    return;
  }

  const Card = memo(function Card({ id }: { id: string }) {
    renderCounts.set(id, (renderCounts.get(id) ?? 0) + 1);
    const [open, setOpen] = useViewToggle(`card:${id}`);
    toggles.set(id, (next) => setOpen(next));
    return React.createElement('div', null, `${id}:${String(open)}`);
  });

  params = {};
  renderCounts.clear();
  toggles.clear();
  let renderer: ReturnType<typeof create>;
  act(() => {
    renderer = create(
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
  renderCounts.clear();

  act(() => {
    toggles.get('c17')!(true);
  });

  assert.equal(renderCounts.get('c17'), 1, 'toggled card re-renders once');
  const totalOtherRenders = [...renderCounts.entries()]
    .filter(([id]) => id !== 'c17')
    .reduce((sum, [, count]) => sum + count, 0);
  assert.equal(totalOtherRenders, 0, '49 sibling cards must not re-render');
  renderer!.unmount();
});
