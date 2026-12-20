import assert from 'node:assert/strict';
import test from 'node:test';

import { runDetailArtifactBrowserHash } from './components/runs/run-detail-url-state.js';
import {
  filtersHash,
  parseFiltersFromHash,
  parseRunsHashState,
  runsHashWithState,
  writeFiltersToHash,
  writeRunsHashState,
} from './state-url-state.js';

test('F414 selecting and closing a run retain shell choices while clearing detail state', (t) => {
  const old = new Map(
    ['location', 'history'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  const location = {
    hash: '#sessions?kind=run&run=old&panels=sidebar,monitor-details&sidebarWidth=320&file=old.ts&subtasks=%21old%3Aworker&stepDetails=old%3A6',
  };
  const current = () => new URLSearchParams(location.hash.split('?')[1]);
  const modes: string[] = [];
  Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
  Object.defineProperty(globalThis, 'history', {
    configurable: true,
    value: {
      pushState(_state: unknown, _title: string, hash: string) {
        modes.push('push');
        location.hash = hash;
      },
      replaceState(_state: unknown, _title: string, hash: string) {
        modes.push('replace');
        location.hash = hash;
      },
    },
  });
  t.after(() => {
    for (const [key, descriptor] of old) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  writeRunsHashState({ run: 'next' }, 'push');
  assert.equal(current().get('run'), 'next');
  assert.equal(current().get('panels'), 'sidebar');
  assert.equal(current().get('file'), null);
  assert.equal(current().get('subtasks'), null);
  assert.equal(current().get('stepDetails'), null);
  writeRunsHashState({}, 'replace');
  assert.equal(current().get('run'), null);
  assert.equal(current().get('panels'), 'sidebar');
  assert.equal(current().get('sidebarWidth'), '320');
  assert.deepEqual(modes, ['push', 'replace']);
});

test('global filters parse and update existing hash params without dropping view params', () => {
  assert.deepEqual(
    parseFiltersFromHash('#sessions?kind=run&projects=cc,ui&machines=mac%20mini&family=fam-1'),
    {
      projects: ['cc', 'ui'],
      machines: ['mac mini'],
    },
  );

  assert.equal(
    filtersHash(
      { projects: ['gateway'], machines: [] },
      '#sessions?kind=run&family=fam-1&machines=old',
    ),
    '#sessions?kind=run&family=fam-1&projects=gateway',
  );
});

test('runs hash state only applies on runs routes and preserves unrelated params', () => {
  assert.deepEqual(
    parseRunsHashState(
      '#sessions?kind=run&run=run-1&runsTab=history&tab=pr-preview&status=failed&projects=cc',
    ),
    {
      run: 'run-1',
      tab: 'history',
      status: 'failed',
    },
  );
  assert.deepEqual(parseRunsHashState('#slot/demo?tab=history'), {});

  assert.equal(
    runsHashWithState(
      { run: 'run-1', tab: 'all', status: '', family: 'fam-2' },
      '#sessions?kind=run&projects=cc&status=done',
    ),
    '#sessions?kind=run&projects=cc&run=run-1&family=fam-2&runsTab=all',
  );
  assert.equal(runsHashWithState({ tab: 'all' }, '#slot/demo'), null);
});

test('changing the selected run clears detail-only step and artifact state', () => {
  assert.equal(
    runsHashWithState(
      { run: '', tab: 'all' },
      '#sessions?kind=run&run=run-1&runsTab=all&tab=pr-preview&file=report.md&step=ci-pass&artifactRun=run-1&artifact=report.md&projects=cc',
    ),
    '#sessions?kind=run&runsTab=all&projects=cc',
  );
  assert.equal(
    runsHashWithState({ run: 'run-2' }, '#sessions?kind=run&run=run-1&step=monitor&projects=cc'),
    '#sessions?kind=run&run=run-2&projects=cc',
  );
});

test('explicit empty shared filters override a browser’s previously saved selection', () => {
  assert.deepEqual(parseFiltersFromHash('#sessions?kind=run&projects=&machines=&runsTab=all'), {
    projects: [],
    machines: [],
  });
});

test('default filters stay out of the URL and restore empty on reload', () => {
  const hash = filtersHash(
    { projects: [], machines: [] },
    '#sessions?kind=run&projects=&machines=&runsTab=all',
  );
  assert.equal(hash, '#sessions?kind=run&runsTab=all');
  assert.equal(parseFiltersFromHash(hash), null);
  assert.equal(filtersHash({ projects: [], machines: [] }, '#fleet'), '#fleet');
});

test('changing embedded runs or returning to the list clears artifact browser choices', () => {
  const hash = runDetailArtifactBrowserHash(
    'run-1',
    {
      query: 'report',
      types: new Set(['markdown']),
      path: 'artifacts/report.md',
      preview: false,
    },
    '#sessions?kind=run&run=run-1&projects=cc',
  );
  assert.equal(
    runsHashWithState({ run: 'run-2' }, hash),
    '#sessions?kind=run&run=run-2&projects=cc',
  );
  assert.equal(
    runsHashWithState({ run: '', tab: 'all' }, hash),
    '#sessions?kind=run&projects=cc&runsTab=all',
  );
});

test('selecting another run or closing detail drops run-owned progress expansion state', () => {
  const hash =
    '#sessions?kind=run&run=old&subtasks=!old%3Aworker&stepDetails=older%3A6&projects=cc&panels=sidebar&sidebarWidth=320';
  for (const run of ['next', '']) {
    const next = runsHashWithState({ run }, hash);
    assert.ok(next);
    const params = new URLSearchParams(next.split('?')[1]);
    assert.equal(params.get('subtasks'), null);
    assert.equal(params.get('stepDetails'), null);
    assert.equal(params.get('projects'), 'cc');
    assert.equal(params.get('sidebarWidth'), '320');
  }
});

test('refreshing the same run retains its progress expansion choices', () => {
  const hash =
    '#sessions?kind=run&run=current&subtasks=%21current%3Aworker&stepDetails=current%3A6';
  assert.equal(runsHashWithState({ run: 'current' }, hash), hash);
});

test('writeFiltersToHash clears projects and machines without re-injecting prior global filters', (t) => {
  const old = new Map(
    ['location', 'history'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  const location = {
    hash: '#fleet?projects=alpha&machines=box1&panels=sidebar&sidebarWidth=300',
  };
  Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
  Object.defineProperty(globalThis, 'history', {
    configurable: true,
    value: {
      replaceState(_state: unknown, _title: string, hash: string) {
        location.hash = hash;
      },
      pushState(_state: unknown, _title: string, hash: string) {
        location.hash = hash;
      },
    },
  });
  t.after(() => {
    for (const [key, descriptor] of old) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  writeFiltersToHash({ projects: ['alpha'], machines: [] });
  assert.equal(location.hash, '#fleet?panels=sidebar&sidebarWidth=300&projects=alpha');

  writeFiltersToHash({ projects: [], machines: [] });
  assert.equal(location.hash, '#fleet?panels=sidebar&sidebarWidth=300');
});
