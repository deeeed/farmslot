import assert from 'node:assert/strict';
import { test } from 'node:test';

import { matchCommandCenterSurface } from '../src/surfaces/command-center.js';
import {
  CANONICAL_VIEW_ROUTES,
  commandCenterUrlError,
  companionRouteFromViewRoute,
  type CompanionViewLocation,
  isRunInventoryView,
  normalizeViewAliasRoute,
  PRIVATE_VIEW_QUERY_PARAMETERS,
  receiveSharedViewLink,
  resolvePlanTabFromParams,
  resolveSharedViewLink,
  sanitizeShareableViewRoute,
  type SharedRunArtifactSelection,
  validViewRoute,
  viewLinkFromRoute,
  viewRouteFromCompanionLink,
  viewRouteFromLink,
} from '../src/surfaces/view-links.js';
import { mergeViewStateParams, viewNullableTextField } from '../src/surfaces/view-state.js';

const base = 'https://cc.example.org/operations/';

test('a retained run links to that exact run without a live run or command context', () => {
  assert.deepEqual(
    resolveSharedViewLink(
      {
        companion: {
          pathname: '/workspace/run/saved-run/timeline',
          params: {},
        },
      },
      base,
    ),
    {
      status: 'available',
      route: '#run/saved-run?panel=timeline',
      url: 'https://cc.example.org/operations/#run/saved-run?panel=timeline&sharedView=1',
    },
  );
});

test('a selected native conversation preserves its node and session but no command lease or draft', () => {
  const result = resolveSharedViewLink(
    {
      companion: {
        pathname: '/native',
        params: {
          sessionObserved: '1',
          sessionId: 'old-session',
          executionNodeId: 'node-2',
          leaseId: 'current-lease',
          generation: '9',
          draft: 'private unsent instruction',
          approvalMode: 'bypass',
        },
      },
    },
    base,
  );
  assert.deepEqual(result, {
    status: 'available',
    route: '#native?sessionId=old-session&executionNodeId=node-2',
    url: 'https://cc.example.org/operations/#native?sessionId=old-session&executionNodeId=node-2&sharedView=1',
  });
});

test('a selected decision has an exact selector; unsupported file tabs cannot fall back to a run', () => {
  const decision = resolveSharedViewLink(
    { companion: { pathname: '/decision/decision-7', params: {} } },
    base,
  );
  assert.equal(
    decision.status === 'available' ? decision.route : null,
    '#decisions?gate=decision-7',
  );
  assert.equal(
    resolveSharedViewLink(
      { companion: { pathname: '/workspace/run/run-1/files', params: {} } },
      base,
    ).status,
    'unavailable',
  );
  assert.equal(
    resolveSharedViewLink({ companion: { pathname: '/settings', params: {} } }, base).status,
    'unavailable',
  );
});

test('unset web URL offers the named configuration reason', () => {
  assert.deepEqual(resolveSharedViewLink({ route: '#run/run-1' }), {
    status: 'unavailable',
    reason: 'web-url-unset',
    message: 'Web link unavailable: set the Command Center URL',
  });
});

test('web bases refuse loopback spellings, credentials and connection-bearing selectors', () => {
  for (const value of [
    'http://cc.example.org',
    'https://localhost',
    'https://local.localhost',
    'https://127.1',
    'https://2130706433',
    'https://[::1]',
    'https://[::ffff:127.0.0.1]',
    'https://user:secret@cc.example.org',
    'https://cc.example.org/?token=secret',
    'https://cc.example.org/#fleet',
  ])
    assert.ok(commandCenterUrlError(value), value);
  assert.equal(commandCenterUrlError(base), null);
  for (const route of [
    '#run/run-1?draft=private',
    '#run/run-1?token=secret',
    '#run/run-1?tab=a&tab=b',
  ])
    assert.equal(resolveSharedViewLink({ route }, base).status, 'unavailable', route);
});

test('CC accepts only the explicitly bound gateway and consumes the web-only marker', () => {
  const deployment = { commandCenterUrl: base, gatewayUrls: ['wss://gateway.example.org/ws'] };
  const url = `${base}#run/run-1?sharedView=1`;
  assert.deepEqual(receiveSharedViewLink(url, 'wss://gateway.example.org/ws', deployment), {
    status: 'accepted',
    route: '#run/run-1',
  });
  assert.equal(
    receiveSharedViewLink(url, 'wss://another.example.org/ws', deployment).status,
    'refused',
  );
  assert.equal(
    receiveSharedViewLink(url, 'wss://gateway.example.org/ws', { ...deployment, gatewayUrls: [] })
      .status,
    'refused',
  );
  assert.equal(
    receiveSharedViewLink(
      `https://other.example.org/operations/#run/run-1?sharedView=1`,
      'wss://gateway.example.org/ws',
      deployment,
    ).status,
    'refused',
  );
  assert.equal(
    receiveSharedViewLink(
      url.replace('sharedView=1', 'sharedView=0'),
      'wss://gateway.example.org/ws',
      deployment,
    ).status,
    'refused',
  );
});

test('ordinary navigation retains current gateway selection and desktop copies exclude the web marker', () => {
  assert.deepEqual(
    receiveSharedViewLink(`${base}#slot/repeated-name`, 'ws://another-gateway:7801', {
      gatewayUrls: [],
    }),
    { status: 'ordinary' },
  );
  assert.equal(
    viewLinkFromRoute('#run/run-1?sharedView=1&step=compile'),
    'farmslot://view/#run/run-1?step=compile',
  );
});

test('artifact links preserve the selected file and criterion rather than opening the run summary', () => {
  const result = resolveSharedViewLink(
    {
      companion: {
        pathname: '/evidence/run-1',
        params: {},
        artifactSelection: {
          runId: 'run-1',
          path: 'captures/after image.png',
          criterionId: 'AC-2',
          traceIndex: 7,
        },
      },
    },
    base,
  );
  assert.equal(result.status, 'available');
  if (result.status !== 'available') return;
  const url = new URL(result.url);
  const [route, query] = url.hash.split('?');
  const params = new URLSearchParams(query);
  assert.equal(route, '#run/run-1');
  assert.equal(params.get('artifactRun'), 'run-1');
  assert.equal(params.get('artifact'), 'captures/after image.png');
  assert.equal(params.get('artifactAc'), 'AC-2');
  assert.equal(params.get('artifactTrace'), '7');
});

test('a recipe attempt file opens in its run', () => {
  const selection = {
    runId: 'saved-run',
    path: 'captures/after.png',
    recipeRunId: 'recipe:recorded-1',
  };
  const share = (artifactSelection: SharedRunArtifactSelection) =>
    resolveSharedViewLink(
      { companion: { pathname: '/artifacts', params: {}, artifactSelection } },
      base,
    );
  const result = share(selection);
  assert.equal(result.status, 'available');
  if (result.status !== 'available') return;
  assert.equal(
    result.route,
    '#run/saved-run?panel=evidence&tab=evidence&recipeRun=recipe%3Arecorded-1&recipeArtifact=captures%2Fafter.png&recipeViewer=1',
  );
  for (const path of ['../private', '/private', 'https://elsewhere/file'])
    assert.equal(share({ ...selection, path }).status, 'unavailable');
  assert.equal(share({ ...selection, recipeRunId: 'not a run' }).status, 'unavailable');
});

test('addresses of the former slot recipe drawer open the same evidence in the run', () => {
  const evidence = '#run/r1?panel=evidence&tab=evidence';
  for (const [former, current] of [
    [
      '#slot/s1?runId=r1&recipeRun=live-run%3Aa&recipeDependency=d.json&recipeNode=n1&recipeEvidenceMode=all&recipeArtifact=a.png&recipeViewer=1&recipeViewerMode=compare&recipeViewerPair=2&reviewDrawer=recipe&tool=files&contextId=c1&projects=core',
      `${evidence}&projects=core&recipeRun=live-run%3Aa&recipeDependency=d.json&recipeNode=n1&recipeEvidenceMode=all&recipeArtifact=a.png&recipeViewer=1&recipeViewerMode=compare&recipeViewerPair=2`,
    ],
    ['#slot/s1/workspace?runId=r1&recipeRun=x', `${evidence}&recipeRun=x`],
    // Nothing selected: the panel itself is what the address named.
    ['#slot/s1?runId=r1&reviewDrawer=recipe', `${evidence}&panels=run-recipe`],
  ])
    assert.equal(normalizeViewAliasRoute(former!), current, former);
  for (const slot of [
    '#slot/s1?runId=r1',
    '#slot/s1?runId=r1&reviewDrawer=primary',
    '#slot/s1?runId=r1&recipeViewer=0',
    // Without its run, nothing says whose recipe it was.
    '#slot/s1?recipeRun=x&reviewDrawer=recipe',
    '#slot/s1?runId=..%2Fx&recipeRun=x',
  ])
    assert.equal(normalizeViewAliasRoute(slot), slot, slot);
});

test('a recipe attempt file keeps its attempt between Command Center and Companion', () => {
  const run = '#run/r1?panel=evidence&tab=evidence&recipeRun=live-run%3Aa&recipeArtifact=a.png';
  for (const [view, companion] of [
    [`${run}&recipeViewer=1`, '/evidence/r1?evidence=a.png&recipeRun=live-run%3Aa'],
    [run, '/workspace/run/r1/evidence?artifact=a.png&recipeRun=live-run%3Aa'],
  ]) {
    assert.equal(companionRouteFromViewRoute(view), companion);
    assert.equal(viewRouteFromCompanionLink(`farmslot:/${companion}`), view);
  }
  assert.equal(
    companionRouteFromViewRoute(
      '#slot/s1?runId=r1&recipeRun=live-run%3Aa&recipeArtifact=a.png&recipeViewer=1&reviewDrawer=recipe',
    ),
    '/evidence/r1?evidence=a.png&recipeRun=live-run%3Aa',
  );
  // A slot link an older app shared.
  assert.equal(
    viewRouteFromCompanionLink(
      'farmslot:///workspace/slot/s1/slot?runId=r1&recipeRun=live-run%3Aa&artifact=a.png&recipeViewer=1',
    ),
    `${run}&recipeViewer=1`,
  );
  assert.equal(
    companionRouteFromViewRoute('#run/r1?recipeRun=live-run%3Aa&recipeArtifact=..%2Fa'),
    null,
  );
});

test('worker terminals share only the explicit observed target fields, with no voice intent or unsent text', () => {
  const worker = {
    nodeId: 'node-3',
    session: 'my worker',
    target: '%8',
    paneId: '%8',
    secret: 'not-view-data',
  };
  const result = resolveSharedViewLink(
    {
      companion: {
        pathname: '/terminal/worker',
        params: { draft: 'private', voiceStart: '1' },
        workerSelection: worker,
      },
    },
    base,
  );
  assert.equal(result.status, 'available');
  if (result.status !== 'available') return;
  const params = new URLSearchParams(new URL(result.url).hash.split('?')[1]);
  assert.deepEqual(JSON.parse(params.get('worker') ?? ''), {
    nodeId: 'node-3',
    session: 'my worker',
    target: '%8',
    paneId: '%8',
  });
  assert.equal(params.has('draft'), false);
  assert.equal(params.has('voiceStart'), false);
  assert.equal(
    resolveSharedViewLink(
      { companion: { pathname: '/terminal/worker', params: { nodeId: 'node-3' } } },
      base,
    ).status,
    'unavailable',
  );
});

test('displayed filters survive an unpinned slot terminal without current-command fields', () => {
  const result = resolveSharedViewLink(
    {
      companion: {
        pathname: '/terminal/current-slot',
        params: { leaseId: 'private' },
        projects: ['project-a'],
        machines: ['node-3'],
      },
    },
    base,
  );
  assert.equal(result.status, 'available');
  if (result.status !== 'available') return;
  const params = new URLSearchParams(new URL(result.url).hash.split('?')[1]);
  assert.equal(new URL(result.url).hash.split('?')[0], '#terminal/current-slot');
  assert.equal(params.has('run'), false);
  assert.equal(params.has('contextId'), false);
  assert.equal(params.get('projects'), 'project-a');
  assert.equal(params.get('machines'), 'node-3');
  assert.equal(params.has('leaseId'), false);
});

test('local-only selections refuse sharing without a parent fallback', () => {
  for (const pathname of [
    '/settings',
    '/connection',
    '/filters',
    '/run-filters',
    '/advanced',
    '/workspace/run/run-1/files',
    '/workspace/run/run-1/diff',
    '/visual-review/run-1',
    '/evidence/run-1',
  ]) {
    assert.equal(
      resolveSharedViewLink({ companion: { pathname, params: {} } }, base).status,
      'unavailable',
      pathname,
    );
  }
  const result = resolveSharedViewLink(
    {
      companion: {
        pathname: '/family/family-1',
        params: {},
        unavailableMessage:
          'Web link unavailable: this family section has no exact Command Center view.',
      },
    },
    base,
  );
  assert.deepEqual(result, {
    status: 'unavailable',
    reason: 'unsupported-view',
    message: 'Web link unavailable: this family section has no exact Command Center view.',
  });
});

test('a retained slot run never resolves through the slot current run', () => {
  const slot = resolveSharedViewLink(
    {
      companion: { pathname: '/workspace/slot/reused-slot/slot', params: { runId: 'retained-A' } },
    },
    base,
  );
  assert.equal(slot.status, 'unavailable');
  if (slot.status === 'unavailable') assert.match(slot.message, /pinned slot view/);
  const terminal = resolveSharedViewLink(
    {
      companion: {
        pathname: '/workspace/slot/reused-slot/terminal',
        params: { runId: 'retained-A', contextId: 'context-A' },
      },
    },
    base,
  );
  assert.equal(terminal.status, 'unavailable');
  if (terminal.status === 'unavailable') assert.match(terminal.message, /pinned slot terminal/);
  assert.equal(
    resolveSharedViewLink(
      {
        companion: {
          pathname: '/terminal/reused-slot',
          params: { runId: ['retained-A', 'current-B'] },
        },
      },
      base,
    ).status,
    'unavailable',
  );
});

test('unfiltered collections explicitly replace saved browser filters and preserve History scope', () => {
  const result = resolveSharedViewLink(
    { companion: { pathname: '/runs', params: {}, projects: [], machines: [], runsTab: 'all' } },
    base,
  );
  assert.equal(
    result.status === 'available' ? result.route : null,
    '#terminal?kind=run&runsTab=all',
  );
});

test('a run terminal without an observed worktree never promises a missing web pane', () => {
  const result = resolveSharedViewLink(
    {
      companion: {
        pathname: '/run-terminal/ordinary-slot-run',
        params: { contextId: 'retained-context' },
      },
    },
    base,
  );
  assert.equal(result.status, 'unavailable');
  if (result.status === 'unavailable') assert.match(result.message, /this run terminal/);
});

test('expanded review rounds survive shared desktop and Companion run links', () => {
  const route = '#run/saved-run?round=review-a&round=review-b';
  assert.equal(resolveSharedViewLink({ route }, base).status, 'available');
  const result = resolveSharedViewLink(
    {
      companion: {
        pathname: '/workspace/run/saved-run/timeline',
        params: { round: ['review-a', 'review-b'] },
      },
    },
    base,
  );
  assert.equal(result.status, 'available');
  if (result.status === 'available')
    assert.deepEqual(new URLSearchParams(result.route.split('?')[1]).getAll('round'), [
      'review-a',
      'review-b',
    ]);
});

test('shared run views preserve panel overrides and selected review rounds', () => {
  const link = resolveSharedViewLink(
    { route: '#run/run-1?panels=run-review-history%2C!run-acceptance&round=review-2' },
    base,
  );
  assert.equal(link.status, 'available');
  assert.equal(
    link.status === 'available' ? new URL(link.url).hash.includes('panels=') : false,
    true,
  );
});

test('a Companion run shares through its configured native scheme when no web URL exists', () => {
  const link = resolveSharedViewLink(
    {
      companion: {
        pathname: '/run/run-1',
        params: {
          round: ['review-1', 'review-3'],
          panels: 'run-review-history',
          draft: 'private instruction',
          token: 'private token',
          leaseId: 'lease',
        },
      },
    },
    undefined,
    'farmslot-development://',
  );
  assert(link.status === 'available');
  const url = new URL(link.url);
  assert.equal(url.protocol, 'farmslot-development:');
  assert.equal(url.pathname, '/run/run-1');
  assert.deepEqual(url.searchParams.getAll('round'), ['review-1', 'review-3']);
  assert.equal(url.searchParams.get('panels'), 'run-review-history');
  for (const key of ['draft', 'token', 'leaseId', 'sharedView'])
    assert.equal(url.searchParams.has(key), false, key);
});

test('a configured web URL remains preferred over the native fallback', () => {
  const link = resolveSharedViewLink(
    { companion: { pathname: '/run/run-1', params: {} } },
    base,
    'farmslot-development',
  );
  assert(link.status === 'available');
  assert.equal(new URL(link.url).protocol, 'https:');
});

test('native artifact links open the actual evidence route with the selected owner and path', () => {
  const link = resolveSharedViewLink(
    {
      companion: {
        pathname: '/artifacts',
        params: {},
        artifactSelection: { runId: 'run-1', path: 'artifacts/proof.png', criterionId: 'AC-1' },
      },
    },
    undefined,
    'farmslot-preview',
  );
  assert(link.status === 'available');
  const url = new URL(link.url);
  assert.equal(url.pathname, '/evidence/run-1');
  assert.equal(url.searchParams.get('evidence'), 'artifacts/proof.png');
  assert.equal(url.searchParams.get('ac'), 'AC-1');
  assert.equal(url.searchParams.get('recipeRun'), 'decision-evidence');
});

test('native-only workspace and family selections share without relaxing web mappings', () => {
  for (const location of [
    {
      pathname: '/workspace/run/run-1/files',
      params: { artifact: 'artifacts/result.md', round: ['one', 'two'] },
    },
    { pathname: '/workspace/run/run-1/diff', params: { path: 'order.ts' } },
    {
      pathname: '/family/family-1',
      params: { section: 'changes' },
      unavailableMessage: 'Web view unavailable',
    },
  ]) {
    const native = resolveSharedViewLink(
      { companion: location },
      undefined,
      'farmslot-development://',
    );
    assert.equal(native.status, 'available');
    if (native.status === 'available') {
      assert.equal(new URL(native.url).pathname, location.pathname);
      if ('path' in location.params)
        assert.equal(new URL(native.url).searchParams.get('path'), 'order.ts');
      if ('section' in location.params)
        assert.equal(new URL(native.url).searchParams.get('section'), 'changes');
    }
    assert.equal(resolveSharedViewLink({ companion: location }, base).status, 'unavailable');
  }
  assert.equal(
    resolveSharedViewLink(
      { companion: { pathname: '/connection', params: { token: 'private' } } },
      undefined,
      'farmslot-development://',
    ).status,
    'unavailable',
  );
});

test('a registered conversation selection keeps allowed current display parameters', () => {
  const link = resolveSharedViewLink(
    {
      companion: {
        pathname: '/native',
        params: mergeViewStateParams(
          { folds: '7,!9', terminalView: 'history', familyCompareIndex: '2', token: 'private' },
          { sessionId: 'session', executionNodeId: 'macpro', sessionObserved: '1' },
        ),
      },
    },
    undefined,
    'farmslot-development://',
  );
  assert.equal(link.status, 'available');
  if (link.status === 'available') {
    const target = new URL(link.url);
    assert.equal(target.searchParams.get('folds'), '7,!9');
    assert.equal(target.searchParams.get('terminalView'), 'history');
    assert.equal(target.searchParams.get('familyCompareIndex'), '2');
    assert.equal(target.searchParams.has('token'), false);
  }
});

test('native sharing retains gate review and backlog editor routes', () => {
  for (const pathname of ['/gate-review/decision-1', '/backlog/edit/item-1']) {
    const link = resolveSharedViewLink(
      { companion: { pathname, params: {} } },
      undefined,
      'farmslot-development://',
    );
    assert.equal(link.status, 'available');
    if (link.status === 'available') assert.equal(new URL(link.url).pathname, pathname);
  }
});

test('registered family views preserve the displayed section', () => {
  const params = mergeViewStateParams(
    { section: 'changes', familyCompareIndex: '2' },
    { runId: 'run-1', evidence: 'all' },
  );
  const link = resolveSharedViewLink(
    { companion: { pathname: '/family/family-1', params } },
    undefined,
    'farmslot-development://',
  );
  assert.equal(link.status, 'available');
  if (link.status === 'available')
    assert.equal(new URL(link.url).searchParams.get('section'), 'changes');
});

test('native launch approval choices round trip through shared links', () => {
  for (const approvalMode of ['ask', 'bypass']) {
    const route = `#native?executionNodeId=local&cwd=%2Ftmp&approvalMode=${approvalMode}`;
    const link = viewLinkFromRoute(route);
    assert.notEqual(link, null, 'the launch choice is a registered view parameter');
    assert.equal(viewRouteFromLink(link), route);
  }
});

test('a Companion timeline link retains verified bytes, attempt, page and paused time', () => {
  const artifactSelection = {
    runId: 'run-1',
    path: 'artifacts/videos/original.mp4',
    recipeRunId: 'current-artifacts',
    criterionId: 'AC-1',
    decisionId: 'older-gate',
    recordingReview: { revision: 'sha256:' + 'a'.repeat(64), page: 1, atMs: 41972 },
  };
  const resolve = (selection = artifactSelection) =>
    resolveSharedViewLink(
      { companion: { pathname: '/artifacts', params: {}, artifactSelection: selection } },
      base,
    );
  const result = resolve();
  assert.equal(result.status, 'available');
  if (result.status !== 'available') return;
  const params = new URLSearchParams(result.route.split('?')[1]);
  assert.equal(params.get('review'), 'AC-1');
  assert.equal(params.get('reviewDecision'), 'older-gate');
  const newer = resolve({ ...artifactSelection, decisionId: 'newer-gate' });
  assert.ok(newer.status === 'available' && newer.route.includes('reviewDecision=newer-gate'));
  assert.notEqual(newer.status === 'available' ? newer.route : null, result.route);
  assert.equal(params.get('reviewFile'), artifactSelection.path);
  assert.equal(params.get('reviewRecording'), artifactSelection.path);
  assert.equal(params.get('reviewRecipe'), 'current-artifacts');
  assert.equal(params.get('reviewTimeline'), '1');
  assert.equal(params.get('reviewAt'), '41.972');
  assert.equal(params.get('reviewRevision'), artifactSelection.recordingReview.revision);
  assert.equal(resolve({ ...artifactSelection, criterionId: '' }).status, 'unavailable');
  assert.equal(
    resolve({
      ...artifactSelection,
      recordingReview: { ...artifactSelection.recordingReview, revision: '' },
    }).status,
    'unavailable',
  );
});

test('plan, drops, aliases and newly registered view parameters validate and sanitize cleanly', () => {
  for (const route of [
    '#plan',
    '#plan?tab=graph',
    '#drops',
    '#drops?drop=drop-123',
    '#sessions',
    '#sessions/slot-1',
    '#chat',
    '#chat?sessionId=sess-1&executionNodeId=local',
    '#clipboard',
    '#violations',
    '#slot/slot-1?session=host',
    '#native?nativeMarkdownView=raw',
    '#doctor?slowest=open',
    '#doctor?healthFilter=warnings&healthNodes=mini',
    '#dispatch?reviewSequence=%5B%5D&reviewSequenceContext=%7B%7D',
    '#slot/slot-1?slotChatMode=native',
  ]) {
    assert.equal(validViewRoute(route), true, route);
  }

  assert.equal(sanitizeShareableViewRoute('#sessions'), '#terminal');
  assert.equal(
    sanitizeShareableViewRoute('#sessions/slot-1?session=host'),
    '#terminal/slot-1?session=host',
  );
  assert.equal(sanitizeShareableViewRoute('#chat'), '#native');
  assert.equal(
    sanitizeShareableViewRoute('#chat?sessionId=sess-1&executionNodeId=local'),
    '#native?sessionId=sess-1&executionNodeId=local',
  );
  assert.equal(
    sanitizeShareableViewRoute('#native?sessionId=sess-1&nativeDrop=farm-board&draft=private'),
    '#native?sessionId=sess-1&nativeDrop=farm-board',
  );
  assert.equal(
    sanitizeShareableViewRoute('#native?nativeFilesTab=terminal&nativeTerminal=pane&draft=private'),
    '#native?nativeFilesTab=terminal&nativeTerminal=pane',
  );
  assert.equal(sanitizeShareableViewRoute('#clipboard?drop=drop-1'), '#drops?drop=drop-1');
  assert.equal(sanitizeShareableViewRoute('#violations'), '#intelligence');
  assert.equal(
    sanitizeShareableViewRoute('#roadmap?projects=farmslot-farm&item=ri_test'),
    '#plan?tab=ideas&projects=farmslot-farm&item=ri_test',
  );
  assert.equal(
    sanitizeShareableViewRoute('#backlog?item=bl_1&mode=edit&machines=mini'),
    '#plan?tab=queue&item=bl_1&mode=edit&machines=mini',
  );
  assert.equal(
    sanitizeShareableViewRoute('#work-graphs?graph=wg_1&node=wn_2&projects=core'),
    '#plan?tab=graph&graph=wg_1&node=wn_2&projects=core',
  );
  const sharedRoadmap = resolveSharedViewLink(
    { route: '#roadmap?projects=farmslot-farm&item=ri_test' },
    base,
  );
  assert.equal(sharedRoadmap.status, 'available');
  if (sharedRoadmap.status === 'available') {
    assert.equal(sharedRoadmap.route, '#plan?tab=ideas&projects=farmslot-farm&item=ri_test');
  }
});

test('sanitizeShareableViewRoute strips private parameters and supports OTA-skew fallback safely', () => {
  for (const key of [
    'connect',
    'token',
    'password',
    'code',
    'draft',
    'draftMode',
    'replay',
    'sharedView',
  ]) {
    assert.equal(PRIVATE_VIEW_QUERY_PARAMETERS.has(key), true, key);
  }
  assert.equal(
    sanitizeShareableViewRoute('#runs?run=r1&token=secret&connect=cfg&sharedView=1&draft=hello'),
    '#terminal?kind=run&run=r1',
  );
  assert.equal(
    sanitizeShareableViewRoute('#runs?token=secret&password=pw&code=999'),
    '#terminal?kind=run',
  );

  // Strict mode rejects unknown routes and unknown parameters.
  assert.equal(sanitizeShareableViewRoute('#future-view?futureParam=1'), null);
  assert.equal(sanitizeShareableViewRoute('#runs?futureParam=1'), null);

  // OTA-skew fallback permits safe new routes/params while still stripping private params and rejecting bad grammar.
  assert.equal(
    sanitizeShareableViewRoute('#future-view?futureParam=1&token=secret&sharedView=1', {
      allowUnknownSafeParams: true,
    }),
    '#future-view?futureParam=1',
  );
  assert.equal(
    sanitizeShareableViewRoute('#plan?tab=graph&otaFlag=yes&connect=secret', {
      allowUnknownSafeParams: true,
    }),
    '#plan?tab=graph&otaFlag=yes',
  );
  for (const unsafe of [
    '#onboarding',
    '#dev',
    '#dev/harness?demo=1',
    '#future-view?bad$key=1',
    '#../escape',
    '#FutureUpper',
    '#future-view?val=%00bad',
    'https://cc.example.org/#fleet',
  ]) {
    assert.equal(
      sanitizeShareableViewRoute(unsafe, { allowUnknownSafeParams: true }),
      null,
      unsafe,
    );
  }
});

test('bidirectional route mappings cover plan, drops, copilot, work-graphs, pr-automation, workers, and native-file', () => {
  const cases: Array<{
    companion: {
      pathname: string;
      params: Record<string, string>;
      projects?: string[];
      machines?: string[];
    };
    expectedRoute: string;
    expectedNativePath: string;
  }> = [
    {
      companion: { pathname: '/(tabs)/plan', params: { tab: 'graph' }, projects: ['core'] },
      expectedRoute: '#plan?projects=core&tab=graph',
      expectedNativePath: '/plan',
    },
    {
      companion: { pathname: '/drops', params: { drop: 'drop-42', q: 'report' } },
      expectedRoute: '#drops?drop=drop-42&q=report',
      expectedNativePath: '/drops',
    },
    {
      companion: { pathname: '/clipboard', params: { drop: 'drop-9' } },
      expectedRoute: '#drops?drop=drop-9',
      expectedNativePath: '/clipboard',
    },
    {
      companion: {
        pathname: '/(tabs)/copilot',
        params: { draft: 'private-unsent' },
        projects: ['core'],
      },
      expectedRoute: '#copilot?projects=core',
      expectedNativePath: '/copilot',
    },
    {
      companion: { pathname: '/work-graphs', params: { graph: 'wg_1', node: 'wn_2' } },
      expectedRoute: '#plan?tab=graph&graph=wg_1&node=wn_2',
      expectedNativePath: '/work-graphs',
    },
    {
      companion: { pathname: '/pr-automation', params: { prTab: 'rules' }, projects: ['core'] },
      expectedRoute: '#prs?projects=core&prSection=automation&prTab=rules',
      expectedNativePath: '/pr-automation',
    },
    {
      companion: { pathname: '/(tabs)/workers', params: {}, machines: ['macpro'] },
      expectedRoute: '#terminal?machines=macpro&facet=all',
      expectedNativePath: '/workers',
    },
    {
      companion: {
        pathname: '/native-file',
        params: {
          sessionId: 'sess-1',
          executionNodeId: 'node-2',
          path: 'src/index.ts',
          nativeMarkdownView: 'raw',
        },
      },
      expectedRoute:
        '#native?sessionId=sess-1&executionNodeId=node-2&nativeFile=src%2Findex.ts&nativeFileView=source&nativeMarkdownView=raw',
      expectedNativePath: '/native-file',
    },
  ];

  for (const entry of cases) {
    const web = resolveSharedViewLink({ companion: entry.companion }, base);
    assert.equal(web.status, 'available', entry.companion.pathname);
    if (web.status === 'available') {
      assert.equal(web.route, entry.expectedRoute, entry.companion.pathname);
    }
    const native = resolveSharedViewLink({ companion: entry.companion }, undefined, 'farmslot');
    assert.equal(native.status, 'available', `native ${entry.companion.pathname}`);
    if (native.status === 'available') {
      const parsed = new URL(native.url);
      assert.equal(parsed.pathname, entry.expectedNativePath);
      assert.equal(parsed.searchParams.has('draft'), false);
      // Native Companion link maps back into Desktop Command Center hash route.
      assert.equal(viewRouteFromCompanionLink(native.url), entry.expectedRoute, native.url);
    }
  }

  // Incomplete or traversal native-file links are refused on both web and native schemes.
  for (const badParams of [
    { sessionId: 'sess-1', path: 'src/index.ts' },
    { sessionId: 'sess-1', executionNodeId: 'node-2', path: '../secret.txt' },
    { sessionId: 'sess-1', executionNodeId: 'node-2', path: '/docs/../private.txt' },
    { sessionId: 'sess-1', executionNodeId: 'node-2', path: '//host/docs/a.md' },
  ]) {
    assert.equal(
      resolveSharedViewLink({ companion: { pathname: '/native-file', params: badParams } }, base)
        .status,
      'unavailable',
    );
    assert.equal(
      resolveSharedViewLink(
        { companion: { pathname: '/native-file', params: badParams } },
        undefined,
        'farmslot',
      ).status,
      'unavailable',
    );
  }
});

test('external native file links preserve the path and anchor across web and Companion', () => {
  for (const path of ['/docs/design notes.md', '~/docs/design notes.md']) {
    const location = {
      companion: {
        pathname: '/native-file',
        params: { sessionId: 'sess-1', executionNodeId: 'node-2', path, line: '12' },
      },
    };
    const web = resolveSharedViewLink(location, base);
    const native = resolveSharedViewLink(location, undefined, 'farmslot');
    assert.equal(web.status, 'available');
    assert.equal(native.status, 'available');
    if (web.status !== 'available' || native.status !== 'available') assert.fail('Missing links');

    const roundTrip = companionRouteFromViewRoute(web.route);
    assert.ok(roundTrip);
    const result = new URL(roundTrip, base);
    assert.equal(result.pathname, '/native-file');
    assert.equal(result.searchParams.get('path'), path);
    assert.equal(result.searchParams.get('line'), '12');
    assert.equal(viewRouteFromCompanionLink(native.url), web.route);
  }
});

test('worker-pinned native files cannot be shared or mapped without their pin', () => {
  const file = { sessionId: 'sess-1', executionNodeId: 'node-2', path: '/docs/design.md' };
  const pin = { runId: 'run-1', contextId: 'ctx-1', generation: 'gen-1', leaseId: 'lease-1' };
  for (const selectors of [
    pin,
    { workerManaged: '1' },
    ...Object.entries(pin).map(([key, value]) => ({ [key]: value })),
  ]) {
    const params = { ...file, ...selectors };
    const location = { companion: { pathname: '/native-file', params } };
    assert.equal(resolveSharedViewLink(location, base).status, 'unavailable');
    assert.equal(resolveSharedViewLink(location, undefined, 'farmslot').status, 'unavailable');
    assert.equal(
      viewRouteFromCompanionLink(`farmslot:///native-file?${new URLSearchParams(params)}`),
      null,
    );
    const route = `#native?${new URLSearchParams({
      sessionId: file.sessionId,
      executionNodeId: file.executionNodeId,
      nativeFile: file.path,
      ...selectors,
    })}`;
    assert.equal(companionRouteFromViewRoute(route), null);
    assert.equal(resolveSharedViewLink({ route }, base).status, 'unavailable');
  }
});

test('Desktop view links round-trip into Companion Expo Router paths and strip private params', () => {
  const roundTrips: Array<[string, string]> = [
    ['farmslot://view/#plan?tab=graph&projects=core', '/(tabs)/plan?tab=graph&projects=core'],
    ['farmslot-development://view/#drops?drop=drop-42', '/drops?drop=drop-42'],
    ['farmslot://view/#clipboard?drop=drop-7', '/drops?drop=drop-7'],
    [
      'farmslot://view/#copilot?projects=core&token=secret&draft=hi',
      '/(tabs)/copilot?projects=core',
    ],
    [
      'farmslot://view/#work-graphs?graph=wg_1&node=wn_2',
      '/(tabs)/plan?tab=graph&graph=wg_1&node=wn_2',
    ],
    ['farmslot://view/#prs?prSection=automation&prTab=rules', '/pr-automation?prTab=rules'],
    [
      'farmslot://view/#prs?pr=42&repo=deeeed%2Ffarmslot',
      '/(tabs)/prs?pr=42&repo=deeeed%2Ffarmslot',
    ],
    ['farmslot://view/#terminal?machines=mini', '/(tabs)/workers?machines=mini'],
    ['farmslot://view/#sessions?projects=core', '/(tabs)/workers?projects=core'],
    [
      'farmslot://view/#sessions/slot-1?session=host',
      '/workspace/slot/slot-1/terminal?session=host',
    ],
    [
      'farmslot://view/#slot/slot-1?runId=run-1&slotChatMode=native',
      '/workspace/slot/slot-1/slot?runId=run-1&slotChatMode=native',
    ],
    [
      'farmslot://view/#run/run-1?panel=timeline&round=r1',
      '/workspace/run/run-1/timeline?round=r1',
    ],
    [
      'farmslot://view/#run/run-1?panel=evidence&tab=evidence&artifactRun=run-1&artifact=captures%2Fafter.png&artifactAc=AC-2',
      '/evidence/run-1?evidence=captures%2Fafter.png&ac=AC-2&recipeRun=decision-evidence',
    ],
    [
      'farmslot://view/#native?sessionId=sess-1&executionNodeId=node-2&nativeFile=src%2Fapp.ts&nativeFileView=source&nativeMarkdownView=raw',
      '/native-file?sessionId=sess-1&executionNodeId=node-2&path=src%2Fapp.ts&nativeMarkdownView=raw',
    ],
    [
      'farmslot://view/#chat?sessionId=sess-1&executionNodeId=node-2',
      '/native?sessionId=sess-1&executionNodeId=node-2',
    ],
    ['farmslot://view/#decisions?gate=dec-9', '/decision/dec-9'],
    ['farmslot://view/#decisions?projects=core', '/(tabs)/inbox?projects=core'],
    ['farmslot://view/#backlog?item=item-1&mode=edit', '/backlog/edit/item-1'],
    ['farmslot://view/#backlog?create=1', '/backlog/create'],
    ['farmslot://view/#roadmap?item=rm-1', '/roadmap/rm-1'],
    [
      'farmslot://view/#family/fam-1?run=run-1&evidence=after',
      '/family/fam-1?runId=run-1&evidence=after',
    ],
    ['farmslot://view/#runs?run=run-1&panel=timeline', '/workspace/run/run-1/timeline'],
    ['farmslot://view/#runs?sort=oldest&projects=core', '/(tabs)/runs?sort=oldest&projects=core'],
    [
      'farmslot://view/#sessions?kind=run&run=run-1&panel=timeline',
      '/workspace/run/run-1/timeline',
    ],
    ['farmslot://view/#sessions?kind=run&tag=ci', '/(tabs)/runs?tag=ci&runsTab=all'],
    [
      'farmslot://view/#sessions?kind=run&facet=attention',
      '/(tabs)/workers?kind=run&facet=attention',
    ],
    [
      'farmslot://view/#sessions?kind=run&sel=run%3Ar1',
      '/(tabs)/workers?kind=run&sel=run%3Ar1&facet=runs',
    ],
    ['farmslot://view/#home?projects=core', '/(tabs)/home?projects=core'],
    ['farmslot://view/#fleet?projects=core', '/(tabs)/fleet?projects=core'],
    ['farmslot://view/#dispatch?projects=core', '/dispatch-queue?projects=core'],
    [
      'farmslot://view/#doctor?healthFilter=degraded&healthNodes=mini%2Cmacpro',
      '/fleet-health?healthFilter=degraded&healthNodes=mini%2Cmacpro',
    ],
  ];

  for (const [desktopLink, expectedCompanion] of roundTrips) {
    assert.equal(companionRouteFromViewRoute(desktopLink), expectedCompanion, desktopLink);
  }

  // Command Center-only or malformed routes return null so Companion can fall back cleanly.
  for (const unmapped of [
    'farmslot://view/#finetune?projects=core',
    'farmslot://view/#finetune',
    'farmslot://view/#config/pool/macwork',
    'farmslot://view/#onboarding',
    'farmslot://view/#dev',
    'farmslot://view/#runs?gateway=wss%3A%2F%2Fevil.example',
    'farmslot://view/',
    'https://evil.example/view/#fleet',
  ]) {
    assert.equal(companionRouteFromViewRoute(unmapped), null, unmapped);
  }
});

test('viewRouteFromCompanionLink maps native Companion links and rejects unsafe inputs', () => {
  assert.equal(viewRouteFromCompanionLink('farmslot:///home?projects=core'), '#home?projects=core');
  assert.equal(
    viewRouteFromCompanionLink('farmslot:///workspace/run/run-1/timeline?round=r1&projects=core'),
    '#run/run-1?projects=core&panel=timeline&round=r1',
  );
  assert.equal(
    viewRouteFromCompanionLink('farmslot:///workspace/slot/slot-1/slot?runId=run-1'),
    '#slot/slot-1?runId=run-1',
  );
  assert.equal(
    viewRouteFromCompanionLink('farmslot:///workspace/slot/slot-1/terminal'),
    '#terminal/slot-1',
  );
  assert.equal(
    viewRouteFromCompanionLink(
      'farmslot:///evidence/run-1?evidence=captures%2Fafter.png&ac=AC-1&recipeRun=decision-evidence',
    ),
    '#run/run-1?panel=evidence&tab=evidence&artifactRun=run-1&artifact=captures%2Fafter.png&artifactAc=AC-1',
  );
  assert.equal(
    viewRouteFromCompanionLink('farmslot:///evidence/run-1'),
    '#run/run-1?panel=evidence&tab=evidence',
  );
  assert.equal(
    viewRouteFromCompanionLink('farmslot://plan?tab=ideas&machines=mini'),
    '#plan?machines=mini&tab=ideas',
  );
  for (const bad of [
    'farmslot:///plan?token=secret',
    'farmslot:///plan?connect=cfg',
    'farmslot:///plan?draft=private',
    'farmslot:///plan?gateway=wss%3A%2F%2Fevil.example',
    'farmslot:///run/run-1?runId=other',
    'farmslot://user:pw@plan',
    'farmslot://plan:8080',
    'farmslot:///plan#approve',
    'farmslot:///../plan',
    'farmslot:///evidence/run-1?evidence=..%2Fsecret',
  ]) {
    assert.equal(viewRouteFromCompanionLink(bad), null, bad);
  }
});

test('tabless legacy backlog bookmarks resolve to queue while graph deep links preserve graph selection', () => {
  assert.equal(
    normalizeViewAliasRoute('#plan?item=bl_42&projects=core'),
    '#plan?tab=queue&item=bl_42&projects=core',
  );
  assert.equal(
    normalizeViewAliasRoute('#plan?create=1&projects=core'),
    '#plan?tab=queue&create=1&projects=core',
  );
  assert.equal(
    normalizeViewAliasRoute('#plan?item=bl_42&mode=edit'),
    '#plan?tab=queue&item=bl_42&mode=edit',
  );
  assert.equal(
    normalizeViewAliasRoute('#plan?sort=title&direction=asc'),
    '#plan?tab=queue&sort=title&direction=asc',
  );
  assert.equal(normalizeViewAliasRoute('#plan?graph=wg_1&view=dag'), '#plan?graph=wg_1&view=dag');
  assert.equal(normalizeViewAliasRoute('#plan'), '#plan');

  assert.equal(resolvePlanTabFromParams(new URLSearchParams('item=bl_42')), 'queue');
  assert.equal(resolvePlanTabFromParams(new URLSearchParams('create=1')), 'queue');
  assert.equal(resolvePlanTabFromParams(new URLSearchParams('sort=title&direction=asc')), 'queue');
  assert.equal(resolvePlanTabFromParams(new URLSearchParams('graph=wg_1&view=dag')), 'graph');
  assert.equal(resolvePlanTabFromParams(new URLSearchParams()), 'graph');

  assert.equal(
    companionRouteFromViewRoute('#plan?item=bl_42&projects=core'),
    '/backlog/bl_42?projects=core',
  );
  assert.equal(companionRouteFromViewRoute('#plan?item=bl_42&mode=edit'), '/backlog/edit/bl_42');
  assert.equal(companionRouteFromViewRoute('#plan?create=1'), '/backlog/create');

  const graphField = viewNullableTextField('graph');
  const fromAlias = companionRouteFromViewRoute('#work-graphs?graph=wg_1&node=wn_2');
  assert.equal(fromAlias, '/(tabs)/plan?tab=graph&graph=wg_1&node=wn_2');
  assert.equal(graphField.read(new URLSearchParams(fromAlias?.split('?')[1] ?? '')), 'wg_1');

  const fromPlan = companionRouteFromViewRoute('#plan?graph=wg_1&view=dag');
  assert.equal(fromPlan, '/(tabs)/plan?graph=wg_1&view=dag');
  assert.equal(graphField.read(new URLSearchParams(fromPlan?.split('?')[1] ?? '')), 'wg_1');
});

test('#runs is an alias for the run inventory and keeps every list parameter', () => {
  const query = 'runsTab=all&family=fam-1&flow=dev&lane=fix&sort=oldest&q=deploy&tag=ci&run=r1';
  assert.equal(normalizeViewAliasRoute(`#runs?${query}`), `#terminal?kind=run&${query}`);
  assert.equal(normalizeViewAliasRoute('#runs'), '#terminal?kind=run');
  assert.equal(normalizeViewAliasRoute('#runs?kind=chat'), '#terminal?kind=run');
  assert.equal(normalizeViewAliasRoute('#runs/compare?a=r1&b=r2'), '#runs/compare?a=r1&b=r2');
  assert.equal(CANONICAL_VIEW_ROUTES.has('runs'), false);
  assert.equal(validViewRoute('#runs?runsTab=all'), true);

  assert.equal(isRunInventoryView(new URLSearchParams('kind=run&family=fam-1')), true);
  for (const workbench of [
    '',
    'kind=chat',
    'kind=run&facet=runs',
    'kind=run&sel=x',
    'kind=run&pane=p',
    'kind=run&sessionQuery=deploy',
    'kind=run&sessionGroup=project',
  ])
    assert.equal(isRunInventoryView(new URLSearchParams(workbench)), false, workbench);
});

test('a run link keeps its meaning in Companion', () => {
  for (const [route, companion] of [
    ['#runs?runsTab=history&status=failed', '/(tabs)/runs?runsTab=history&status=failed'],
    ['#sessions?kind=run&tag=ci', '/(tabs)/runs?tag=ci&runsTab=all'],
    ['#sessions?kind=run&tag=ci&runsTab=active', '/(tabs)/runs?tag=ci&runsTab=active'],
    ['#sessions?kind=run&sessionQuery=x', '/(tabs)/workers?kind=run&sessionQuery=x&facet=runs'],
    ['#sessions?sel=run%3Ar1', '/(tabs)/workers?sel=run%3Ar1&facet=all'],
  ])
    assert.equal(companionRouteFromViewRoute(route!), companion, route);
  // Companion's Sessions filtered to runs is not the run list.
  for (const [workers, view] of [
    ['?kind=run', '#terminal?facet=runs&kind=run'],
    ['?sessionQuery=deploy', '#terminal?facet=all&sessionQuery=deploy'],
    ['?sessionGroup=flat', '#terminal?facet=all&sessionGroup=flat'],
    ['', '#terminal?facet=all'],
    ['?nativePanes=local%3Ac1', '#terminal?nativePanes=local%3Ac1'],
    [
      '?nativePanes=local%3Ac1&nativePanes=local%3Ac2',
      '#terminal?nativePanes=local%3Ac1&nativePanes=local%3Ac2',
    ],
  ])
    assert.equal(viewRouteFromCompanionLink(`farmslot://workers${workers}`), view, workers);

  const recording = 'artifactTrace=7&artifactPhase=end';
  const evidence = companionRouteFromViewRoute(
    `#sessions?kind=run&run=r1&artifactRun=r1&artifact=artifacts%2Fa.mp4&${recording}`,
  );
  assert.match(evidence ?? '', /^\/evidence\/r1\?/);
  const back = new URLSearchParams(
    viewRouteFromCompanionLink(`farmslot:/${evidence}`)?.split('?')[1],
  );
  assert.deepEqual([back.get('artifactTrace'), back.get('artifactPhase')], ['7', 'end']);

  // A link to a saved snapshot never opens the current evidence instead, in either app.
  const bundle = 'a'.repeat(64);
  const snapshot = `snapshotDecision=dec-1&snapshotBundle=${bundle}`;
  const pins = `evidenceDecision=dec-1&bundleDigest=${bundle}`;
  for (const [view, companion] of [
    [`#runs?run=r1&${snapshot}`, `/workspace/run/r1/evidence?${pins}`],
    [
      `#run/r1?artifactRun=r1&artifact=a.md&${snapshot}`,
      `/evidence/r1?${pins}&evidence=a.md&recipeRun=decision-evidence`,
    ],
  ]) {
    assert.equal(companionRouteFromViewRoute(view!), companion, view);
    const returned = new URLSearchParams(
      viewRouteFromCompanionLink(`farmslot:/${companion}`)?.split('?')[1],
    );
    assert.deepEqual(
      [returned.get('snapshotDecision'), returned.get('snapshotBundle')],
      ['dec-1', bundle],
      companion,
    );
  }
  for (const selector of [
    'recipeRun=rr-1',
    'recipeArtifact=a.png',
    'recipeViewer=1',
    'recipeNode=check',
    'recipeDependency=d',
    'reviewDrawer=recipe',
  ])
    for (const pin of [snapshot, 'snapshotDecision=dec-1', 'snapshotBundle=nope'])
      assert.equal(companionRouteFromViewRoute(`#slot/s1?${selector}&${pin}`), null, selector);
  assert.ok(companionRouteFromViewRoute(`#slot/s1?${snapshot}`), 'a gate link stays in the slot');
  const pinned = { runId: 'r1', evidenceDecision: 'dec-1', bundleDigest: bundle };
  const file = { pathname: '/evidence/[runId]', params: pinned };
  const share = (companion: CompanionViewLocation, web?: string) => {
    const link = resolveSharedViewLink({ companion }, web, 'farmslot');
    return link.status === 'available' ? (web ? link.route : link.url) : link.status;
  };
  assert.match(
    share({ ...file, artifactSelection: { runId: 'r1', path: 'a.md' } }, base),
    new RegExp(snapshot),
  );
  // The document viewer shares its own selection: a retained file's recipe run is not a slot's.
  const viewer = {
    pathname: '/artifacts',
    params: {},
    artifactSelection: {
      runId: 'r1',
      path: 'a.md',
      slotId: 's1',
      recipeRunId: 'current-artifacts',
      decisionId: 'dec-1',
      bundleDigest: bundle,
    },
  };
  assert.match(share(viewer, base), new RegExp(`^#run/r1\\?.*artifact=a.md&${snapshot}$`));
  // The app's own link names the recipe attempt the file came from, pinned or not.
  const attempt = { ...viewer.artifactSelection, recipeRunId: 'rr-1' };
  const native = new URL(share({ ...viewer, artifactSelection: attempt }));
  assert.equal(native.searchParams.get('recipeRun'), 'rr-1');
  // A runner that records no id leaves the attempt named by its folder.
  const folder = 'artifacts/recipe-runs/recipe-1';
  assert.equal(
    companionRouteFromViewRoute(
      `#run/r1?panel=evidence&recipeRun=${folder}&recipeArtifact=a.png&recipeViewer=1`,
    ),
    `/evidence/r1?${new URLSearchParams({ evidence: 'a.png', recipeRun: folder })}`,
  );
  assert.equal(
    companionRouteFromViewRoute('#run/r1?panel=evidence&recipeRun=a/../b&recipeArtifact=a.png'),
    null,
  );
  // The step and the comparison on show survive the way to Companion and back.
  const step =
    '#run/r1?panel=evidence&tab=evidence&recipeRun=rr-1&recipeArtifact=a.png&recipeViewer=1&recipeNode=check&recipeViewerMode=compare&recipeViewerPair=2';
  const inApp = new URL(companionRouteFromViewRoute(step) ?? '', 'x://app');
  const stepBack = share(
    {
      pathname: '/evidence/[runId]',
      params: { runId: 'r1', ...Object.fromEntries(inApp.searchParams) },
    },
    base,
  );
  assert.deepEqual(
    [...new URLSearchParams(stepBack.split('?')[1])].sort(),
    [...new URLSearchParams(step.split('?')[1])].sort(),
  );
  // A decision's own file is no recipe attempt.
  const decided = share(
    {
      pathname: '/workspace/run/[runId]/evidence',
      params: { runId: 'r1', recipeRun: 'decision-evidence', artifact: 'a.png' },
    },
    base,
  );
  assert.match(decided, /^#run\/r1\?/);
  assert.ok(!decided.includes('recipe'), decided);
  assert.equal(
    normalizeViewAliasRoute('#slot/s1?runId=r1&recipeRun=decision-evidence'),
    '#slot/s1?runId=r1&recipeRun=decision-evidence',
  );
  // A link to a saved snapshot keeps naming it.
  assert.ok(
    normalizeViewAliasRoute(`#slot/s1?runId=r1&recipeRun=rr-1&${snapshot}`).includes(snapshot),
  );
  // Without a run, the slot link keeps what it names for Command Center to look up.
  assert.equal(
    companionRouteFromViewRoute('#slot/s1?recipeRun=rr-1&recipeArtifact=a.png'),
    '/workspace/slot/s1/slot?recipeRun=rr-1&recipeArtifact=a.png',
  );
  // A diff opens with its snapshot, but is not shared back: it may show one attempt's changes.
  const diff = { pathname: '/workspace/run/[runId]/diff', params: pinned };
  assert.equal(
    companionRouteFromViewRoute(`#runs?run=r1&tab=diff&${snapshot}`),
    `/workspace/run/r1/diff?${pins}`,
  );
  for (const chosen of [{}, { recipeRun: 'rr-1' }, { diffPath: 'a.ts' }])
    assert.equal(share({ ...diff, params: { ...pinned, ...chosen } }, base), 'unavailable');

  // What the Runs screen itself shares: filters live in its store, not its route.
  const shared = resolveSharedViewLink(
    {
      companion: {
        pathname: '/runs',
        params: {},
        runsTab: 'all',
        runFilters: {
          flow: '',
          lane: '',
          sort: 'newest',
          search: '',
          tag: '',
          status: 'failed',
          family: 'fam-1',
        },
      },
    },
    base,
  );
  assert.equal(shared.status, 'available');
  assert.match(
    shared.status === 'available' ? shared.route : '',
    /^#terminal\?.*kind=run&runsTab=all&status=failed&family=fam-1/,
  );
});

test('surface matching resolves Sessions aliases to the surface their query selects', () => {
  for (const [hash, surfaceId] of [
    ['#runs?family=fam-1', 'runs-list'],
    ['#sessions?kind=run&family=fam-1', 'runs-list'],
    ['#sessions', 'terminal'],
    ['#sessions?kind=run&facet=attention', 'terminal'],
    ['#sessions/slot-1', 'terminal'],
    ['#runs/compare?a=r1&b=r2', 'runs-compare'],
  ])
    assert.equal(matchCommandCenterSurface(hash)?.surface.surfaceId, surfaceId, hash);
  assert.equal(
    matchCommandCenterSurface('#sessions?kind=run&family=fam-1')?.context.selectedFamilyId,
    'fam-1',
  );
});

test('evals selections round-trip between Command Center and Companion', () => {
  const route = '#evals?view=plan&dataset=shop-bugs&evalRetries=2';
  assert.equal(
    companionRouteFromViewRoute(route),
    '/evals?view=plan&dataset=shop-bugs&evalRetries=2',
  );
  const shared = resolveSharedViewLink(
    {
      companion: {
        pathname: '/evals',
        params: { view: 'plan', dataset: 'shop-bugs', evalRetries: '2' },
      },
    },
    base,
  );
  assert.equal(shared.status === 'available' && shared.route, route);
});

test('analytics selections round-trip between Command Center and Companion', () => {
  const route = '#analytics?view=ops&range=30d&project=core&flowType=dev';
  assert.equal(
    companionRouteFromViewRoute(route),
    '/analytics?view=ops&range=30d&project=core&flowType=dev',
  );
  const shared = resolveSharedViewLink(
    {
      companion: {
        pathname: '/analytics',
        params: { view: 'ops', range: '30d', project: 'core', flowType: 'dev' },
      },
    },
    base,
  );
  assert.equal(shared.status === 'available' && shared.route, route);
});
