import assert from 'node:assert/strict';
import test from 'node:test';

import { createLazyViewRegistry, type LazyViewState } from './lazy-views.js';

test('deduplicates concurrent loads and notifies listeners on loading -> loaded', async () => {
  let loadCalls = 0;
  let resolveLoad!: () => void;
  const registry = createLazyViewRegistry({
    runs: {
      label: 'Runs',
      load: () => {
        loadCalls += 1;
        return new Promise<void>((resolve) => {
          resolveLoad = resolve;
        });
      },
    },
  });

  const events: Array<{ key: string; status: LazyViewState['status'] }> = [];
  const unsub = registry.subscribe((key, state) => {
    events.push({ key, status: state.status });
  });

  assert.deepEqual(registry.getState('runs'), { status: 'idle' });
  const first = registry.load('runs');
  const second = registry.load('runs');
  assert.equal(first, second);
  assert.equal(loadCalls, 1);
  assert.deepEqual(registry.getState('runs'), { status: 'loading' });

  resolveLoad();
  const [okA, okB] = await Promise.all([first, second]);
  assert.equal(okA, true);
  assert.equal(okB, true);
  assert.deepEqual(registry.getState('runs'), { status: 'loaded' });
  assert.deepEqual(events, [
    { key: 'runs', status: 'loading' },
    { key: 'runs', status: 'loaded' },
  ]);

  // Subsequent loads are immediate no-ops without re-invoking the loader.
  assert.equal(await registry.load('runs'), true);
  assert.equal(loadCalls, 1);
  unsub();
});

test('surfaces errors cleanly via load and ensure', async () => {
  let attempt = 0;
  const registry = createLazyViewRegistry({
    config: {
      label: 'Settings',
      load: async () => {
        attempt += 1;
        throw new Error(`chunk 404 #${attempt}`);
      },
    },
  });

  const okFirst = await registry.load('config');
  assert.equal(okFirst, false);
  assert.deepEqual(registry.getState('config'), { status: 'error', error: 'chunk 404 #1' });

  await assert.rejects(() => registry.ensure('config'), /chunk 404 #2/);
  assert.equal(attempt, 2);
});

test('retry clears prior error state and succeeds when loader recovers', async () => {
  let shouldFail = true;
  const registry = createLazyViewRegistry({
    doctor: {
      label: 'Gateway Doctor',
      load: async () => {
        if (shouldFail) throw new Error('offline');
      },
    },
  });

  assert.equal(await registry.load('doctor'), false);
  assert.deepEqual(registry.getState('doctor'), { status: 'error', error: 'offline' });

  shouldFail = false;
  assert.equal(await registry.retry('doctor'), true);
  assert.deepEqual(registry.getState('doctor'), { status: 'loaded' });
  await registry.ensure('doctor');
});

test('treats pre-registered customElements as already loaded without invoking loader', async () => {
  const original = globalThis.customElements;
  let loadCalls = 0;
  try {
    Object.defineProperty(globalThis, 'customElements', {
      configurable: true,
      value: {
        get: (name: string) => (name === 'pre-defined-el' ? class {} : undefined),
      },
    });
    const registry = createLazyViewRegistry({
      predefined: {
        label: 'Predefined',
        tagName: 'pre-defined-el',
        load: async () => {
          loadCalls += 1;
        },
      },
    });
    assert.deepEqual(registry.getState('predefined'), { status: 'loaded' });
    assert.equal(await registry.load('predefined'), true);
    assert.equal(loadCalls, 0);
  } finally {
    Object.defineProperty(globalThis, 'customElements', {
      configurable: true,
      value: original,
    });
  }
});
