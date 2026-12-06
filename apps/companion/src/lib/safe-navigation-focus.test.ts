import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { IsFocusedContext } from 'expo-router/build/react-navigation/core/useIsFocused';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

import { useSafeFocusEffect, useSafeIsFocused } from './safe-navigation-focus';

interface FakeNavigation {
  isFocused: () => boolean;
  addListener: (event: 'focus' | 'blur', cb: () => void) => () => void;
  emit: (event: 'focus' | 'blur') => void;
  setFocused: (next: boolean) => void;
  listenerCount: (event: 'focus' | 'blur') => number;
}

function createFakeNavigation(initiallyFocused: boolean): FakeNavigation {
  let focused = initiallyFocused;
  const listeners: Record<'focus' | 'blur', Set<() => void>> = {
    focus: new Set(),
    blur: new Set(),
  };
  return {
    isFocused: () => focused,
    addListener(event, cb) {
      listeners[event].add(cb);
      return () => {
        listeners[event].delete(cb);
      };
    },
    emit(event) {
      focused = event === 'focus';
      for (const cb of [...listeners[event]]) cb();
    },
    setFocused(next) {
      focused = next;
    },
    listenerCount(event) {
      return listeners[event].size;
    },
  };
}

function mountFocusHook<Args extends unknown[], Result>(
  exportName: 'useSafeIsFocused' | 'useSafeFocusEffect',
  contexts: { isFocused?: boolean; navigation?: FakeNavigation },
) {
  const NavCtx = { id: 'NavigationContext' };
  const FocusedCtx = { id: 'IsFocusedContext' };
  const cells: unknown[] = [];
  const effects: Array<{ deps: readonly unknown[]; cleanup?: () => void }> = [];
  let cell = 0;
  let effect = 0;
  let pending: Array<() => void> = [];

  const react = {
    useContext(ctx: unknown) {
      if (ctx === FocusedCtx) return contexts.isFocused;
      if (ctx === NavCtx) return contexts.navigation;
      return undefined;
    },
    useState(initial: unknown) {
      const index = cell++;
      if (!(index in cells)) {
        cells[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
      }
      return [
        cells[index],
        (next: unknown) => {
          cells[index] =
            typeof next === 'function' ? (next as (prev: unknown) => unknown)(cells[index]) : next;
        },
      ];
    },
    useEffect(callback: () => unknown, deps: readonly unknown[]) {
      const index = effect++;
      const previous = effects[index];
      if (
        previous &&
        deps.length === previous.deps.length &&
        deps.every((value, at) => Object.is(value, previous.deps[at]))
      ) {
        return;
      }
      pending.push(() => {
        previous?.cleanup?.();
        const cleanup = callback();
        effects[index] = {
          deps,
          ...(typeof cleanup === 'function' ? { cleanup: cleanup as () => void } : {}),
        };
      });
    },
  };

  const modules: Record<string, unknown> = {
    react,
    'expo-router/build/react-navigation/core/NavigationContext': { NavigationContext: NavCtx },
    'expo-router/build/react-navigation/core/useIsFocused': { IsFocusedContext: FocusedCtx },
  };
  const exports: Record<string, unknown> = {};
  const compiled = ts.transpileModule(
    readFileSync(fileURLToPath(new URL('./safe-navigation-focus.ts', import.meta.url)), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;

  vm.runInNewContext(
    compiled,
    {
      exports,
      console,
      Error,
      require(name: string) {
        if (!(name in modules)) throw new Error(`Unexpected dependency ${name}`);
        return modules[name];
      },
    },
    { timeout: 1000 },
  );

  const hook = exports[exportName] as (...args: Args) => Result;
  return {
    render(...args: Args): Result {
      cell = 0;
      effect = 0;
      pending = [];
      const result = hook(...args);
      for (const run of pending) run();
      return result;
    },
    cleanup() {
      for (const entry of effects) entry.cleanup?.();
    },
  };
}

test('useSafeIsFocused and useSafeFocusEffect render cleanly with no NavigationContext or IsFocusedContext', () => {
  function RootOverlayProbe() {
    const focusedDefault = useSafeIsFocused();
    const focusedFallbackFalse = useSafeIsFocused(false);
    useSafeFocusEffect(() => undefined);
    return React.createElement(
      'output',
      null,
      JSON.stringify({ focusedDefault, focusedFallbackFalse }),
    );
  }

  const html = renderToStaticMarkup(React.createElement(RootOverlayProbe));
  assert.match(html, /&quot;focusedDefault&quot;:true/);
  assert.match(html, /&quot;focusedFallbackFalse&quot;:false/);
});

test('useSafeIsFocused prefers IsFocusedContext when inside a screen navigator', () => {
  function Probe() {
    return React.createElement('output', null, String(useSafeIsFocused()));
  }

  const focusedHtml = renderToStaticMarkup(
    React.createElement(IsFocusedContext.Provider, { value: true }, React.createElement(Probe)),
  );
  const blurredHtml = renderToStaticMarkup(
    React.createElement(IsFocusedContext.Provider, { value: false }, React.createElement(Probe)),
  );
  assert.equal(focusedHtml, '<output>true</output>');
  assert.equal(blurredHtml, '<output>false</output>');

  const navOnly = createFakeNavigation(false);
  const mountedNavOnly = mountFocusHook<[boolean?], boolean>('useSafeIsFocused', {
    navigation: navOnly,
  });
  assert.equal(mountedNavOnly.render(), false);
  mountedNavOnly.cleanup();
});

test('useSafeIsFocused tracks NavigationContext focus and blur transitions and unsubscribes cleanly', () => {
  const nav = createFakeNavigation(true);
  const mounted = mountFocusHook<[boolean?], boolean>('useSafeIsFocused', { navigation: nav });

  assert.equal(mounted.render(), true);
  assert.equal(nav.listenerCount('focus'), 1);
  assert.equal(nav.listenerCount('blur'), 1);

  nav.emit('blur');
  assert.equal(mounted.render(), false);

  nav.emit('focus');
  assert.equal(mounted.render(), true);

  mounted.cleanup();
  assert.equal(nav.listenerCount('focus'), 0);
  assert.equal(nav.listenerCount('blur'), 0);
});

test('useSafeFocusEffect falls back to plain effect/cleanup without NavigationContext and respects enabled flag', () => {
  const events: string[] = [];
  const effect = () => {
    events.push('run');
    return () => {
      events.push('cleanup');
    };
  };

  const mounted = mountFocusHook<[() => void | (() => void), boolean?], void>(
    'useSafeFocusEffect',
    {},
  );
  mounted.render(effect, false);
  assert.deepEqual(events, []);

  mounted.render(effect, true);
  assert.deepEqual(events, ['run']);

  mounted.cleanup();
  assert.deepEqual(events, ['run', 'cleanup']);
});

test('useSafeFocusEffect binds to NavigationContext focus/blur without double-running on initial focus', () => {
  const nav = createFakeNavigation(true);
  const events: string[] = [];
  const effect = () => {
    events.push('focus');
    return () => {
      events.push('blur');
    };
  };

  const mounted = mountFocusHook<[() => void | (() => void), boolean?], void>(
    'useSafeFocusEffect',
    { navigation: nav },
  );

  mounted.render(effect);
  assert.deepEqual(events, ['focus']);

  // Duplicate focus event while already focused must not double-run.
  nav.emit('focus');
  assert.deepEqual(events, ['focus']);

  nav.emit('blur');
  assert.deepEqual(events, ['focus', 'blur']);

  nav.emit('focus');
  assert.deepEqual(events, ['focus', 'blur', 'focus']);

  mounted.cleanup();
  assert.deepEqual(events, ['focus', 'blur', 'focus', 'blur']);
  assert.equal(nav.listenerCount('focus'), 0);
  assert.equal(nav.listenerCount('blur'), 0);
});
