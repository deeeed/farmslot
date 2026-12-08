import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  commandCenterUrlError,
  PRIVATE_VIEW_QUERY_PARAMETERS,
  receiveSharedViewLink,
  resolveSharedViewLink,
  sanitizeShareableViewRoute,
  validViewRoute,
  viewLinkFromRoute,
  viewRouteFromLink,
} from '../src/surfaces/view-links.js';
import { mergeViewStateParams } from '../src/surfaces/view-state.js';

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

test('recipe evidence requires its observed slot and never substitutes a current run', () => {
  const selection = {
    runId: 'saved-run',
    path: 'captures/after.png',
    recipeRunId: 'recipe:recorded-1',
  };
  assert.equal(
    resolveSharedViewLink(
      { companion: { pathname: '/artifacts', params: {}, artifactSelection: selection } },
      base,
    ).status,
    'unavailable',
  );
  const result = resolveSharedViewLink(
    {
      companion: {
        pathname: '/artifacts',
        params: {},
        artifactSelection: { ...selection, slotId: 'saved-slot' },
      },
    },
    base,
  );
  assert.equal(result.status, 'available');
  if (result.status !== 'available') return;
  const [route, query] = new URL(result.url).hash.split('?');
  const params = new URLSearchParams(query);
  assert.equal(route, '#slot/saved-slot');
  assert.equal(params.get('runId'), 'saved-run');
  assert.equal(params.get('recipeRun'), 'recipe:recorded-1');
  assert.equal(params.get('recipeArtifact'), 'captures/after.png');
  assert.equal(params.get('recipeViewer'), '1');
  for (const path of ['../private', '/private', 'https://elsewhere/file']) {
    assert.equal(
      resolveSharedViewLink(
        {
          companion: {
            pathname: '/artifacts',
            params: {},
            artifactSelection: { ...selection, path, slotId: 'saved-slot' },
          },
        },
        base,
      ).status,
      'unavailable',
    );
  }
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
    '/workers',
    '/advanced',
    '/pr-automation',
    '/copilot',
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
  assert.equal(result.status === 'available' ? result.route : null, '#runs?runsTab=all');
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
    '#clipboard',
    '#violations',
    '#slot/slot-1?session=host',
    '#native?nativeMarkdownView=raw',
    '#doctor?slowest=open',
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
  assert.equal(sanitizeShareableViewRoute('#clipboard?drop=drop-1'), '#drops?drop=drop-1');
  assert.equal(sanitizeShareableViewRoute('#violations'), '#intelligence');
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
    '#runs?run=r1',
  );
  assert.equal(sanitizeShareableViewRoute('#runs?token=secret&password=pw&code=999'), '#runs');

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
