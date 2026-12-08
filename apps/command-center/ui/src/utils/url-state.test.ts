import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildHash,
  getHashParam,
  hashRoute,
  hashSearch,
  navigateHash,
  navigationHash,
  parseHashRoute,
  prepareNavigationLink,
  readViewChoice,
  viewChoiceHash,
} from './url-state.js';

test('F414 repeated link activation derives inherited choices from the authored href', () => {
  const expanded = 'http://localhost:5175/#runs?panels=sidebar&sidebarWidth=320';
  const collapsed = 'http://localhost:5175/#runs?sidebarWidth=320';
  const first = prepareNavigationLink('#doctor', undefined, expanded);
  assert.ok(first);
  assert.equal(new URL(first.appliedHref).hash, '#doctor?panels=sidebar&sidebarWidth=320');
  const next = prepareNavigationLink(first.appliedHref, first, collapsed);
  assert.ok(next);
  assert.equal(new URL(next.appliedHref).hash, '#doctor?sidebarWidth=320');
  const explicit = prepareNavigationLink('#doctor?panels=sidebar', undefined, collapsed);
  assert.ok(explicit);
  assert.equal(new URL(explicit.appliedHref).hash, '#doctor?panels=sidebar&sidebarWidth=320');
  assert.equal(prepareNavigationLink(null, undefined, expanded), null);
  assert.equal(prepareNavigationLink('', undefined, expanded), null);
  assert.equal(prepareNavigationLink('https://example.com/#runs', undefined, expanded), null);
});

test('F414 navigation after an async action carries shell choices into the destination URL', async (t) => {
  const descriptors = new Map(
    ['location', 'history'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  const location = { hash: '#dispatch?panels=sidebar&sidebarWidth=320&file=private-draft' };
  const currentHash = () => location.hash;
  const writes: string[] = [];
  const states: unknown[] = [];
  Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
  Object.defineProperty(globalThis, 'history', {
    configurable: true,
    value: {
      replaceState(_data: unknown, _title: string, hash: string) {
        states.push(_data);
        writes.push(hash);
        location.hash = hash;
      },
      pushState(_data: unknown, _title: string, hash: string) {
        states.push(_data);
        writes.push(hash);
        location.hash = hash;
      },
    },
  });
  t.after(() => {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  await Promise.resolve();
  navigateHash('run/new-run');
  assert.equal(currentHash(), '#run/new-run?panels=sidebar&sidebarWidth=320');
  const keptState = { source: 'existing history entry' };
  navigateHash('#config/pool', 'replace', keptState);
  assert.equal(states.at(-1), keptState);
  assert.equal(currentHash(), '#config/pool?panels=sidebar&sidebarWidth=320');
  const count = writes.length;
  navigateHash('#config/pool', 'push');
  assert.equal(
    writes.length,
    count,
    'inherited shell choices must not create redundant history entries',
  );
  navigateHash('#runs?panels=!sidebar', 'push');
  assert.equal(new URLSearchParams(currentHash().split('?')[1]).get('panels'), '!sidebar');
});

test('hash helpers parse route and query consistently', () => {
  const hash = '#slot/demo?file=src%2Findex.ts&resource=ios%20sim';

  assert.equal(hashRoute(hash), 'slot/demo');
  assert.equal(hashSearch(hash), 'file=src%2Findex.ts&resource=ios%20sim');
  assert.equal(getHashParam('file', hash), 'src/index.ts');
  assert.equal(getHashParam('resource', hash), 'ios sim');
});

test('parseHashRoute returns an isolated URLSearchParams object', () => {
  const parsed = parseHashRoute('#runs?family=abc');

  parsed.params.set('run', 'def');

  assert.equal(parsed.route, 'runs');
  assert.equal(buildHash(parsed.route, parsed.params), '#runs?family=abc&run=def');
});

test('context-configured view choices round-trip, omit defaults and preserve unrelated state', () => {
  const context = { route: 'doctor', param: 'slowest', defaultValue: 'closed' };
  const opened = viewChoiceHash(context, 'open', '#doctor?projects=demo');
  assert.equal(opened, '#doctor?projects=demo&slowest=open');
  assert.equal(readViewChoice(context, opened), 'open');
  const closed = viewChoiceHash(context, 'closed', opened);
  assert.equal(closed, '#doctor?projects=demo');
  assert.equal(readViewChoice(context, closed), 'closed');
  assert.equal(readViewChoice(context, '#runs?slowest=open'), 'closed');
  assert.equal(viewChoiceHash(context, 'open', '#runs?tab=history'), '#runs?tab=history');
});

test('navigationHash carries global projects and machines filters across routes unless overridden', () => {
  assert.equal(
    navigationHash('#runs', '#fleet?projects=alpha&machines=box1'),
    '#runs?projects=alpha&machines=box1',
  );
  assert.equal(
    navigationHash('#runs?runsTab=all', '#fleet?projects=alpha&machines=box1&panels=sidebar'),
    '#runs?runsTab=all&panels=sidebar&projects=alpha&machines=box1',
  );
  // Explicit destination filter wins while unspecified global filter is still inherited.
  assert.equal(
    navigationHash('#runs?projects=beta', '#fleet?projects=alpha&machines=box1'),
    '#runs?projects=beta&machines=box1',
  );
  // Explicit empty filter parameter is respected and never overwritten by source.
  assert.equal(
    navigationHash('#runs?projects=&machines=', '#fleet?projects=alpha&machines=box1'),
    '#runs?projects=&machines=',
  );
  // Authoritative filter writers can opt out of inheriting global filters when clearing.
  assert.equal(
    navigationHash('#fleet', '#fleet?projects=alpha&machines=box1&panels=sidebar', {
      inheritGlobalFilters: false,
    }),
    '#fleet?panels=sidebar',
  );
});

test('prepareNavigationLink carries global filters and supports destination overrides without mutating sourceHref', () => {
  const currentUrl = 'http://localhost:5175/#fleet?projects=alpha&machines=box1&panels=sidebar';
  const nav = prepareNavigationLink('#runs', undefined, currentUrl);
  assert.ok(nav);
  assert.equal(nav.sourceHref, '#runs');
  assert.equal(new URL(nav.appliedHref).hash, '#runs?panels=sidebar&projects=alpha&machines=box1');
  const restored = prepareNavigationLink(nav.appliedHref, nav, currentUrl, '#runs?runsTab=all');
  assert.ok(restored);
  assert.equal(restored.sourceHref, '#runs');
  assert.equal(
    new URL(restored.appliedHref).hash,
    '#runs?runsTab=all&panels=sidebar&projects=alpha&machines=box1',
  );
});
