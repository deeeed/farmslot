import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import { createViewStateContext, viewListField } from '@farmslot/protocol';

let storedReads = 0;
mock.module('@react-native-async-storage/async-storage', {
  defaultExport: {
    getItem: async () => {
      storedReads++;
      return JSON.stringify({ projects: ['old'] });
    },
    setItem: async () => undefined,
  },
});

function createFakeView(initial = '') {
  let params = new URLSearchParams(initial);
  const listeners = new Set<() => void>();
  const view = createViewStateContext({
    read: () => params,
    write(next) {
      params = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  return {
    view,
    getParams: () => params,
    setParams(next: string) {
      params = new URLSearchParams(next);
      for (const listener of listeners) listener();
    },
  };
}

test('screen URLs own global/run filters before preferences load, including omitted defaults', async () => {
  const { bindViewStateFilters } = await import('../components/view-state-filters');
  const { useFilterStore } = await import('../store/filters');
  const { useRunFilterStore } = await import('../store/run-filters');
  const fake = createFakeView(
    'projects=chosen&machines=mini&sort=oldest&status=failed&family=fam-1&q=deploy',
  );
  const stop = bindViewStateFilters(fake.view);
  try {
    await useFilterStore.getState().init();
    assert.equal(storedReads, 0, 'saved preferences cannot replace an incoming URL');
    assert.deepEqual(useFilterStore.getState().filters, {
      projects: ['chosen'],
      machines: ['mini'],
    });
    const { family, search, sort, status } = useRunFilterStore.getState().filters;
    assert.deepEqual([sort, status, family, search], ['oldest', 'failed', 'fam-1', 'deploy']);
    assert.equal(useRunFilterStore.getState().activeCount(), 4, 'Refine counts what hides runs');
    useRunFilterStore.getState().clearFamily();
    assert.equal(fake.getParams().has('family'), false);
    useFilterStore.getState().toggleProject('second');
    assert.deepEqual(fake.view.get(viewListField('projects', [], 'csv')), ['chosen', 'second']);
    useFilterStore.getState().clearAll();
    assert.equal(fake.getParams().has('projects'), false);
    assert.equal(fake.getParams().has('machines'), false);
    fake.setParams('');
    assert.equal(useRunFilterStore.getState().filters.sort, 'newest');
    assert.deepEqual(useFilterStore.getState().filters, { projects: [], machines: [] });
  } finally {
    stop();
  }
});

test('tab focus preserves active global filters instead of clobbering with empty or stale tab snapshots', async () => {
  const { bindViewStateFilters } = await import('../components/view-state-filters');
  const { useFilterStore } = await import('../store/filters');
  const projectField = viewListField('projects', [], 'csv');
  const machineField = viewListField('machines', [], 'csv');

  const tabA = createFakeView('projects=alpha&machines=macpro');
  const tabB = createFakeView('tab=graph');

  const stopA = bindViewStateFilters(tabA.view, { globalSync: 'inbound' });
  try {
    assert.deepEqual(useFilterStore.getState().filters, {
      projects: ['alpha'],
      machines: ['macpro'],
    });

    // Switch focus to Tab B (which has no global filter params yet): must keep active global filters
    // and sync them into Tab B's route params while preserving Tab B's own `tab=graph`.
    const stopB = bindViewStateFilters(tabB.view, { globalSync: 'focus' });
    assert.deepEqual(useFilterStore.getState().filters, {
      projects: ['alpha'],
      machines: ['macpro'],
    });
    assert.deepEqual(tabB.view.get(projectField), ['alpha']);
    assert.deepEqual(tabB.view.get(machineField), ['macpro']);
    assert.equal(tabB.getParams().get('tab'), 'graph');

    // Switch back to Tab A and mutate global filters to a different selection.
    const stopA2 = bindViewStateFilters(tabA.view, { globalSync: 'focus' });
    useFilterStore.getState().clearAll();
    useFilterStore.getState().toggleProject('beta');
    useFilterStore.getState().toggleMachine('mini');
    assert.deepEqual(useFilterStore.getState().filters, {
      projects: ['beta'],
      machines: ['mini'],
    });

    // Tab B still holds stale `projects=alpha&machines=macpro` from the earlier visit.
    // Refocusing Tab B (both in explicit `'focus'` mode and default `'auto'` mode) must NOT
    // revert the global filter store back to `alpha`/`macpro`!
    assert.deepEqual(tabB.view.get(projectField), ['alpha']);
    const stopB2 = bindViewStateFilters(tabB.view);
    assert.deepEqual(useFilterStore.getState().filters, {
      projects: ['beta'],
      machines: ['mini'],
    });
    assert.deepEqual(tabB.view.get(projectField), ['beta']);
    assert.deepEqual(tabB.view.get(machineField), ['mini']);

    // Clearing all global filters on Tab A and returning to Tab B also stays cleared.
    const stopA3 = bindViewStateFilters(tabA.view, { globalSync: 'focus' });
    useFilterStore.getState().clearAll();
    const stopB3 = bindViewStateFilters(tabB.view, { globalSync: 'focus' });
    assert.deepEqual(useFilterStore.getState().filters, { projects: [], machines: [] });
    assert.deepEqual(tabB.view.get(projectField), []);
    assert.deepEqual(tabB.view.get(machineField), []);

    stopB();
    stopA2();
    stopB2();
    stopA3();
    stopB3();
  } finally {
    stopA();
  }
});

test('explicit inbound deep-link filter parameters still apply over active global filters', async () => {
  const { bindViewStateFilters } = await import('../components/view-state-filters');
  const { useFilterStore } = await import('../store/filters');

  const tabA = createFakeView('projects=alpha&machines=macpro');
  const stopA = bindViewStateFilters(tabA.view, { globalSync: 'inbound' });
  try {
    assert.deepEqual(useFilterStore.getState().filters, {
      projects: ['alpha'],
      machines: ['macpro'],
    });

    // Inbound deep link with explicit `projects=gamma&machines=mini` replaces global filters.
    const deepLinkedTab = createFakeView('tab=ideas&projects=gamma&machines=mini');
    const stopDeep = bindViewStateFilters(deepLinkedTab.view, { globalSync: 'inbound' });
    assert.deepEqual(useFilterStore.getState().filters, {
      projects: ['gamma'],
      machines: ['mini'],
    });

    // Inbound deep link WITHOUT global filter params preserves active global filters.
    const filterlessDeepLink = createFakeView('tab=queue');
    const stopDeep2 = bindViewStateFilters(filterlessDeepLink.view, { globalSync: 'inbound' });
    assert.deepEqual(useFilterStore.getState().filters, {
      projects: ['gamma'],
      machines: ['mini'],
    });
    assert.deepEqual(filterlessDeepLink.view.get(viewListField('projects', [], 'csv')), ['gamma']);
    assert.deepEqual(filterlessDeepLink.view.get(viewListField('machines', [], 'csv')), ['mini']);

    stopDeep();
    stopDeep2();
  } finally {
    stopA();
  }
});
