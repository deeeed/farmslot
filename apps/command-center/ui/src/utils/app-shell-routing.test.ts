import assert from 'node:assert/strict';
import test from 'node:test';

import type { FeatureFlagsMap } from '@farmslot/protocol';

import {
  GATEWAY_CANDIDATES_STORAGE_KEY,
  GATEWAY_SOURCE_STORAGE_KEY,
  GATEWAY_URL_STORAGE_KEY,
} from '../gateway-url.js';

import {
  isDevCaptureHash,
  resolveDefaultRouteForEmptyHash,
  resolveShellHashState,
} from './app-shell-routing.js';

const ALL_ENABLED_FLAGS: FeatureFlagsMap = {
  copilot: true,
  copilotOverlay: true,
  devices: true,
  drops: true,
  alphaFeatures: true,
};

test('isDevCaptureHash recognizes dev capture/demo/focus flags only on dev routes', () => {
  assert.equal(isDevCaptureHash('dev?capture=1'), true);
  assert.equal(isDevCaptureHash('dev/slot?demo=1'), true);
  assert.equal(isDevCaptureHash('dev/run?focus=1'), true);
  assert.equal(isDevCaptureHash('dev/run?other=1'), false);
  assert.equal(isDevCaptureHash('fleet?capture=1'), false);
});

test('resolveShellHashState handles non-farm access levels and redirects empty native hashes', () => {
  const nativeEmpty = resolveShellHashState({
    currentHash: '',
    access: 'native',
    connection: 'connected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'fleet',
  });
  assert.equal(nativeEmpty.route, 'native');
  assert.equal(nativeEmpty.replaceHash, '#native');
  assert.equal(nativeEmpty.closeCommandPalette, true);
  assert.equal(nativeEmpty.closeCopilotOverlay, true);

  const noneAccess = resolveShellHashState({
    currentHash: '#decisions?gate=g-42',
    access: 'none',
    connection: 'disconnected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'fleet',
  });
  assert.equal(noneAccess.route, undefined);
  assert.equal(noneAccess.decisionGateParam, 'g-42');
  assert.equal(noneAccess.closeCommandPalette, true);
});

test('resolveShellHashState parses prefixed routes, aliases, and disabled feature bounces', () => {
  const compare = resolveShellHashState({
    currentHash: '#runs/compare?a=r1&b=r2',
    access: 'farm',
    connection: 'connected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'fleet',
  });
  assert.equal(compare.route, 'run-compare');
  assert.equal(compare.compareIdA, 'r1');
  assert.equal(compare.compareIdB, 'r2');

  const slotWorkspace = resolveShellHashState({
    currentHash: '#slot/mm1/workspace',
    access: 'farm',
    connection: 'connected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'fleet',
  });
  assert.equal(slotWorkspace.route, 'slot');
  assert.equal(slotWorkspace.slotParam, 'mm1');

  const violationsAlias = resolveShellHashState({
    currentHash: '#violations',
    access: 'farm',
    connection: 'connected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'fleet',
  });
  assert.equal(violationsAlias.route, 'intelligence');
  assert.equal(violationsAlias.replaceHash, '#intelligence');

  const disabledDevices = resolveShellHashState({
    currentHash: '#devices',
    access: 'farm',
    connection: 'connected',
    featureFlags: { ...ALL_ENABLED_FLAGS, devices: false },
    defaultRoute: 'fleet',
  });
  assert.equal(disabledDevices.route, 'fleet');
  assert.equal(disabledDevices.replaceHash, '#fleet');
});

test('an old recipe drawer address opens that evidence in its run', () => {
  const resolve = (currentHash: string, access: 'farm' | 'native' = 'farm') =>
    resolveShellHashState({
      currentHash,
      access,
      connection: 'connected',
      featureFlags: ALL_ENABLED_FLAGS,
      defaultRoute: 'fleet',
    });
  const old = '#slot/mm1?runId=run-1&recipeRun=valid-1&recipeArtifact=a.png&file=x.ts';
  const moved = resolve(old);
  assert.deepEqual(
    [moved.route, moved.runParam, moved.replaceHash],
    [
      'run',
      'run-1',
      '#run/run-1?panel=evidence&tab=evidence&recipeRun=valid-1&recipeArtifact=a.png',
    ],
  );
  assert.equal(resolve(old, 'native').route, 'native');
  for (const kept of [
    '#slot/mm1?runId=run-1&file=x.ts',
    '#slot/mm1?runId=run-1&reviewDrawer=primary',
  ]) {
    assert.equal(resolve(kept).route, 'slot', kept);
    assert.equal(resolve(kept).replaceHash, undefined, kept);
  }
});

test('a member has two pages, their pull requests and Chat', () => {
  for (const [currentHash, route, replaceHash] of [
    ['', 'prs', '#prs'],
    ['#prs?memberTab=requests', 'prs', undefined],
    ['#fleet', 'prs', '#prs'],
    ['#native?sessionId=s1', 'native', undefined],
  ] as const) {
    const state = resolveShellHashState({
      currentHash,
      access: 'member',
      connection: 'connected',
      featureFlags: ALL_ENABLED_FLAGS,
      defaultRoute: 'home',
    });
    assert.deepEqual([state.route, state.replaceHash], [route, replaceHash], currentHash);
  }
});

test('an empty address becomes #home and keeps its view fields', () => {
  for (const [currentHash, replaceHash] of [
    ['', '#home'],
    ['#?workPanel=steps', '#home?workPanel=steps'],
  ] as const) {
    const state = resolveShellHashState({
      currentHash,
      access: 'farm',
      connection: 'connected',
      featureFlags: ALL_ENABLED_FLAGS,
      defaultRoute: 'home',
    });
    assert.deepEqual([state.route, state.replaceHash], ['home', replaceHash]);
  }
});

test('resolveShellHashState bounces onboarding to Home when already connected', () => {
  const connectedOnboarding = resolveShellHashState({
    currentHash: '#onboarding',
    access: 'farm',
    connection: 'connected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'fleet',
  });
  assert.equal(connectedOnboarding.route, 'home');
  assert.equal(connectedOnboarding.replaceHash, '#home');
  assert.equal(connectedOnboarding.closeCopilotOverlay, undefined);

  const disconnectedOnboarding = resolveShellHashState({
    currentHash: '#onboarding',
    access: 'farm',
    connection: 'disconnected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'onboarding',
  });
  assert.equal(disconnectedOnboarding.route, 'onboarding');
  assert.equal(disconnectedOnboarding.replaceHash, undefined);
  assert.equal(disconnectedOnboarding.closeCopilotOverlay, true);
});

test('resolveShellHashState keeps Co-Pilot overlay open across normal farm route navigations', () => {
  const persistentFarmHashes = [
    '#fleet',
    '#runs',
    '#sessions?kind=run',
    '#prs',
    '#prs?pr=48322',
    '#plan',
    '#roadmap',
    '#backlog',
    '#work-graphs',
    '#terminal',
    '#devices',
    '#config',
    '#config/settings?section=quick-asks',
    '#slot/mm1',
    '#run/run-123',
    '#runs/compare?a=r1&b=r2',
    '#decisions?gate=g-42',
    '#drops',
  ];

  for (const currentHash of persistentFarmHashes) {
    const resolved = resolveShellHashState({
      currentHash,
      access: 'farm',
      connection: 'connected',
      featureFlags: ALL_ENABLED_FLAGS,
      defaultRoute: 'fleet',
    });
    assert.equal(
      resolved.closeCopilotOverlay,
      undefined,
      `${currentHash} should keep Co-Pilot overlay open`,
    );
  }
});

test('resolveShellHashState closes Co-Pilot overlay on full copilot, dev capture, disabled flag, or non-farm access', () => {
  const fullCopilot = resolveShellHashState({
    currentHash: '#copilot',
    access: 'farm',
    connection: 'connected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'fleet',
  });
  assert.equal(fullCopilot.route, 'copilot');
  assert.equal(fullCopilot.closeCopilotOverlay, true);

  const devCapture = resolveShellHashState({
    currentHash: '#dev/slot?capture=1',
    access: 'farm',
    connection: 'connected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'fleet',
  });
  assert.equal(devCapture.devCaptureMode, true);
  assert.equal(devCapture.closeCopilotOverlay, true);

  const flagOffDirect = resolveShellHashState({
    currentHash: '#runs',
    access: 'farm',
    connection: 'connected',
    featureFlags: { ...ALL_ENABLED_FLAGS, copilotOverlay: false },
    defaultRoute: 'fleet',
  });
  assert.equal(flagOffDirect.closeCopilotOverlay, true);

  const flagOffPrefixed = resolveShellHashState({
    currentHash: '#slot/mm1',
    access: 'farm',
    connection: 'connected',
    featureFlags: { ...ALL_ENABLED_FLAGS, copilotOverlay: false },
    defaultRoute: 'fleet',
  });
  assert.equal(flagOffPrefixed.closeCopilotOverlay, true);

  const noAccess = resolveShellHashState({
    currentHash: '#fleet',
    access: 'none',
    connection: 'disconnected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'fleet',
  });
  assert.equal(noAccess.closeCopilotOverlay, true);
});

test('resolveDefaultRouteForEmptyHash defaults global admins and desktop to Home while preserving onboarding for unconfigured non-admin browsers', () => {
  assert.equal(
    resolveDefaultRouteForEmptyHash({
      featureFlags: ALL_ENABLED_FLAGS,
      isGlobalAdmin: true,
      isDesktop: false,
    }),
    'home',
  );
  assert.equal(
    resolveDefaultRouteForEmptyHash({
      featureFlags: { ...ALL_ENABLED_FLAGS, copilot: false },
      isGlobalAdmin: true,
      isDesktop: false,
    }),
    'home',
  );
  assert.equal(
    resolveDefaultRouteForEmptyHash({
      featureFlags: ALL_ENABLED_FLAGS,
      isGlobalAdmin: false,
      isDesktop: true,
    }),
    'home',
  );

  const prevLocation = globalThis.location;
  const prevStorage = globalThis.localStorage;
  const store = new Map<string, string>();
  const fakeStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, 'location', {
    value: { host: 'farmslot.io', protocol: 'https:', hash: '' },
    configurable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    value: fakeStorage,
    configurable: true,
  });
  try {
    // Unconfigured non-admin web browser with only implicit gateway discovery routes to onboarding.
    assert.equal(
      resolveDefaultRouteForEmptyHash({
        featureFlags: ALL_ENABLED_FLAGS,
        isGlobalAdmin: false,
        isDesktop: false,
      }),
      'onboarding',
    );

    // Once a gateway URL is stored, non-admin web browser lands on fleet.
    store.set(GATEWAY_URL_STORAGE_KEY, 'wss://gw.example.com/ws');
    store.set(GATEWAY_CANDIDATES_STORAGE_KEY, JSON.stringify(['wss://gw.example.com/ws']));
    store.set(GATEWAY_SOURCE_STORAGE_KEY, 'stored');
    assert.equal(
      resolveDefaultRouteForEmptyHash({
        featureFlags: ALL_ENABLED_FLAGS,
        isGlobalAdmin: false,
        isDesktop: false,
      }),
      'home',
    );
  } finally {
    Object.defineProperty(globalThis, 'location', { value: prevLocation, configurable: true });
    Object.defineProperty(globalThis, 'localStorage', { value: prevStorage, configurable: true });
  }
});

test('resolveShellHashState lands empty hash on fleet and keeps #copilot and #dispatch directly reachable', () => {
  const emptyFleet = resolveShellHashState({
    currentHash: '',
    access: 'farm',
    connection: 'connected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'fleet',
  });
  assert.equal(emptyFleet.route, 'fleet');
  assert.equal(emptyFleet.closeCopilotOverlay, undefined);

  const directDispatch = resolveShellHashState({
    currentHash: '#dispatch',
    access: 'farm',
    connection: 'connected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'fleet',
  });
  assert.equal(directDispatch.route, 'dispatch');
  assert.equal(directDispatch.closeCopilotOverlay, undefined);

  const directCopilot = resolveShellHashState({
    currentHash: '#copilot',
    access: 'farm',
    connection: 'connected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'fleet',
  });
  assert.equal(directCopilot.route, 'copilot');
  assert.equal(directCopilot.closeCopilotOverlay, true);
});

test('resolveShellHashState normalizes legacy roadmap, backlog, and work-graphs routes to #plan retaining query params even with alpha off', () => {
  const alphaOffFlags: FeatureFlagsMap = { ...ALL_ENABLED_FLAGS, alphaFeatures: false };

  const roadmap = resolveShellHashState({
    currentHash: '#roadmap?projects=farmslot-farm&item=ri_test',
    access: 'farm',
    connection: 'connected',
    featureFlags: alphaOffFlags,
    defaultRoute: 'fleet',
  });
  assert.equal(roadmap.route, 'plan');
  assert.ok(roadmap.replaceHash?.startsWith('#plan?'));
  const roadmapParams = new URLSearchParams(roadmap.replaceHash?.split('?')[1]);
  assert.equal(roadmapParams.get('tab'), 'ideas');
  assert.equal(roadmapParams.get('projects'), 'farmslot-farm');
  assert.equal(roadmapParams.get('item'), 'ri_test');

  const backlog = resolveShellHashState({
    currentHash: '#backlog?item=bl_42&machines=mini&mode=edit',
    access: 'farm',
    connection: 'connected',
    featureFlags: alphaOffFlags,
    defaultRoute: 'fleet',
  });
  assert.equal(backlog.route, 'plan');
  const backlogParams = new URLSearchParams(backlog.replaceHash?.split('?')[1]);
  assert.equal(backlogParams.get('tab'), 'queue');
  assert.equal(backlogParams.get('item'), 'bl_42');
  assert.equal(backlogParams.get('machines'), 'mini');
  assert.equal(backlogParams.get('mode'), 'edit');

  const workGraphs = resolveShellHashState({
    currentHash: '#work-graphs?graph=wg_1&node=n_2&projects=core',
    access: 'farm',
    connection: 'connected',
    featureFlags: alphaOffFlags,
    defaultRoute: 'fleet',
  });
  assert.equal(workGraphs.route, 'plan');
  const graphParams = new URLSearchParams(workGraphs.replaceHash?.split('?')[1]);
  assert.equal(graphParams.get('tab'), 'graph');
  assert.equal(graphParams.get('graph'), 'wg_1');
  assert.equal(graphParams.get('node'), 'n_2');
  assert.equal(graphParams.get('projects'), 'core');

  // Tabless legacy backlog bookmarks on #plan normalize to tab=queue while bare #plan and #plan?graph= stay on Graph.
  const tablessBacklog = resolveShellHashState({
    currentHash: '#plan?item=bl_99&mode=edit&projects=core',
    access: 'farm',
    connection: 'connected',
    featureFlags: alphaOffFlags,
    defaultRoute: 'fleet',
  });
  assert.equal(tablessBacklog.route, 'plan');
  const tablessBacklogParams = new URLSearchParams(tablessBacklog.replaceHash?.split('?')[1]);
  assert.equal(tablessBacklogParams.get('tab'), 'queue');
  assert.equal(tablessBacklogParams.get('item'), 'bl_99');
  assert.equal(tablessBacklogParams.get('mode'), 'edit');
  assert.equal(tablessBacklogParams.get('projects'), 'core');

  const tablessCreate = resolveShellHashState({
    currentHash: '#plan?create=1',
    access: 'farm',
    connection: 'connected',
    featureFlags: alphaOffFlags,
    defaultRoute: 'fleet',
  });
  assert.equal(tablessCreate.route, 'plan');
  assert.equal(new URLSearchParams(tablessCreate.replaceHash?.split('?')[1]).get('tab'), 'queue');

  const tablessSort = resolveShellHashState({
    currentHash: '#plan?sort=title&direction=asc',
    access: 'farm',
    connection: 'connected',
    featureFlags: alphaOffFlags,
    defaultRoute: 'fleet',
  });
  assert.equal(tablessSort.route, 'plan');
  const tablessSortParams = new URLSearchParams(tablessSort.replaceHash?.split('?')[1]);
  assert.equal(tablessSortParams.get('tab'), 'queue');
  assert.equal(tablessSortParams.get('sort'), 'title');
  assert.equal(tablessSortParams.get('direction'), 'asc');

  const barePlan = resolveShellHashState({
    currentHash: '#plan',
    access: 'farm',
    connection: 'connected',
    featureFlags: alphaOffFlags,
    defaultRoute: 'fleet',
  });
  assert.equal(barePlan.route, 'plan');
  assert.equal(barePlan.replaceHash, undefined);
});

test('#runs lands on the Sessions run inventory with every parameter it carried', () => {
  const resolve = (currentHash: string) =>
    resolveShellHashState({
      currentHash,
      access: 'farm',
      connection: 'connected',
      featureFlags: ALL_ENABLED_FLAGS,
      defaultRoute: 'fleet',
    });
  const query = 'runsTab=all&family=fam-1&flow=dev&lane=fix&sort=oldest&q=deploy&tag=ci&run=r1';

  for (const [currentHash, replaceHash] of [
    ['#runs', '#sessions?kind=run'],
    [`#runs?${query}`, `#sessions?kind=run&${query}`],
    [`#sessions?kind=run&${query}`, undefined],
    [`#terminal?kind=run&${query}`, `#sessions?kind=run&${query}`],
  ] as const) {
    const resolved = resolve(currentHash);
    assert.equal(resolved.route, 'runs', currentHash);
    assert.equal(resolved.replaceHash, replaceHash, currentHash);
    // `run` selects an inventory row here, never a terminal pane.
    assert.equal(resolved.terminalRunParam, '', currentHash);
    assert.equal(resolved.slotParam, '', currentHash);
  }

  // Terminal targets and workbench filters keep the Sessions screen.
  const pane = resolve('#sessions?run=r1');
  assert.equal(pane.route, 'terminal');
  assert.equal(pane.terminalRunParam, 'r1');
  assert.equal(resolve('#sessions/slot-1?kind=run').slotParam, 'slot-1');
  for (const workbench of [
    'facet=runs',
    'kind=run&facet=needs-you',
    'kind=run&sel=run%3Ar1',
    'kind=run&sessionQuery=deploy&sessionGroup=project',
  ])
    assert.equal(resolve(`#sessions?${workbench}`).route, 'terminal', workbench);
  // Named, the facet keeps it the workbench after the search is cleared.
  assert.equal(
    resolve('#sessions?kind=run&sessionQuery=deploy').replaceHash,
    '#sessions?kind=run&sessionQuery=deploy&facet=runs',
  );
  assert.equal(resolve('#sessions?sel=run%3Ar1').replaceHash, '#sessions?sel=run%3Ar1&facet=all');
  // The terminals search and group too, so those alone do not name the workbench.
  assert.equal(resolve('#sessions?sessionQuery=deploy').replaceHash, undefined);
});
