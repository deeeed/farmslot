import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveSharedViewLink } from '@farmslot/protocol/surfaces/view-links';

import { routeFromDeepLink, routeFromProfileLink } from '../src/deep-links.mjs';
import { attentionBadge } from '../src/preferences.mjs';
import { viewLinkFromRoute } from '../src/view-links.mjs';

const run = '123e4567-e89b-12d3-a456-426614174000';

test('deep links target runs, their gates, slots and main views', () => {
  for (const kind of ['run', 'gate']) {
    assert.equal(routeFromDeepLink(`farmslot://${kind}/${run}`), `#runs?run=${run}`);
  }
  assert.equal(routeFromDeepLink('farmslot://slot/runner-1'), '#slot/runner-1');
  assert.equal(
    routeFromDeepLink(`farmslot://slot/runner-1?runId=${run}`),
    `#slot/runner-1?runId=${run}`,
  );
  assert.equal(routeFromDeepLink('FARMSLOT://RUN/abc'), '#runs?run=abc');
  for (const view of ['fleet', 'runs', 'decisions'])
    assert.equal(routeFromDeepLink(`farmslot://${view}`), `#${view}`);
});

test('external links cannot supply authority, credentials, actions or arbitrary navigation', () => {
  for (const value of [
    null,
    '',
    'https://run/example',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'farmslot://run',
    'farmslot://user:secret@run/example',
    'farmslot://run:80/example',
    'farmslot://run/id?token=secret',
    'farmslot://slot/id?gateway=wss://evil.example',
    'farmslot://run/id?runId=other',
    'farmslot://run/id#approve',
    'farmslot://run/id/approve',
    'farmslot://slot/../run/id',
    'farmslot://run/a%2fb',
    'farmslot://run/%2e%2e',
    'farmslot://run/a\\b',
    'farmslot://run/id\n',
    'farmslot://run/' + 'x'.repeat(513),
  ])
    assert.equal(routeFromDeepLink(value), null, String(value));
});

test('an import link opens the prefilled form and nothing else', () => {
  const pack = 'https://github.com/acme/farm';
  const route = `#import?pack=${encodeURIComponent(pack)}`;
  assert.equal(routeFromDeepLink(`farmslot://import?pack=${pack}`), route);
  assert.equal(routeFromDeepLink(`farmslot://import?pack=${pack}&ref=main`), `${route}&ref=main`);
  assert.equal(routeFromProfileLink(`farmslot-dev://import?pack=${pack}`, 'farmslot-dev'), route);
  for (const value of [
    'farmslot://import',
    'farmslot://import?pack=/etc/passwd',
    'farmslot://import?pack=https://user:token@github.com/acme/farm',
    `farmslot://import?pack=${pack}&step=apply`,
    `farmslot://import?pack=${pack}&ref=-x`,
  ])
    assert.equal(routeFromDeepLink(value), null, value);
});

test('full-view copy links reopen through the incoming OS link handler', () => {
  for (const route of [
    `#runs?run=${run}&step=monitor`,
    `#run/${run}?artifactRun=${run}&artifact=artifacts%2Freport.md`,
    `#family/${run}?run=${run}&tokens=run`,
  ])
    assert.equal(routeFromDeepLink(viewLinkFromRoute(route)), route);
  assert.equal(routeFromDeepLink('farmslot://view/#runs?token=secret'), null);
});

test('inbound Companion native deep links map into matching Command Center hash routes', () => {
  const cases = [
    [
      `farmslot:///workspace/run/${run}/timeline?round=review-1`,
      `#run/${run}?panel=timeline&round=review-1`,
    ],
    [
      `farmslot:///workspace/run/${run}/evidence?recipeRun=rr-1&artifact=captures%2Fafter.png`,
      `#run/${run}?panel=evidence&tab=evidence&recipeRun=rr-1&recipeArtifact=captures%2Fafter.png`,
    ],
    [`farmslot:///workspace/run/${run}/gate?decisionId=dec-7`, '#decisions?gate=dec-7'],
    ['farmslot:///workspace/slot/slot-1/slot', '#slot/slot-1'],
    [`farmslot:///workspace/slot/slot-1/slot?runId=${run}`, `#slot/slot-1?runId=${run}`],
    ['farmslot:///workspace/slot/slot-1/terminal', '#terminal/slot-1'],
    [
      `farmslot:///evidence/${run}?evidence=artifacts%2Fproof.png&ac=AC-1&recipeRun=decision-evidence`,
      `#run/${run}?panel=evidence&tab=evidence&artifactRun=${run}&artifact=artifacts%2Fproof.png&artifactAc=AC-1`,
    ],
    [`farmslot:///evidence/${run}`, `#run/${run}?panel=evidence&tab=evidence`],
    ['farmslot:///plan?tab=graph&projects=core', '#plan?projects=core&tab=graph'],
    ['farmslot://plan?tab=ideas', '#plan?tab=ideas'],
    ['farmslot:///drops?drop=drop-42', '#drops?drop=drop-42'],
    ['farmslot:///clipboard', '#drops'],
    ['farmslot:///copilot?projects=core', '#copilot?projects=core'],
    ['farmslot:///work-graphs?graph=wg_1&node=wn_2', '#plan?tab=graph&graph=wg_1&node=wn_2'],
    ['farmslot:///pr-automation?prTab=rules', '#prs?prSection=automation&prTab=rules'],
    ['farmslot:///workers?machines=mini', '#terminal?machines=mini&facet=all'],
    [
      'farmslot:///native-file?sessionId=sess-1&executionNodeId=node-2&path=src%2Findex.ts&nativeMarkdownView=raw',
      '#native?sessionId=sess-1&executionNodeId=node-2&nativeFile=src%2Findex.ts&nativeFileView=source&nativeMarkdownView=raw',
    ],
    [
      `farmslot:///terminal/worker?workerRef=${encodeURIComponent(
        JSON.stringify({ nodeId: 'node-1', session: 'worker-a', target: '%4' }),
      )}`,
      `#terminal?worker=${encodeURIComponent(
        JSON.stringify({ nodeId: 'node-1', session: 'worker-a', target: '%4' }),
      )}`,
    ],
  ];
  for (const [link, expected] of cases) {
    assert.equal(routeFromDeepLink(link), expected, link);
  }

  // Round-trip directly from Companion's native share generator.
  const sharedFromCompanion = resolveSharedViewLink(
    { companion: { pathname: '/(tabs)/plan', params: { tab: 'graph' }, projects: ['core'] } },
    undefined,
    'farmslot',
  );
  assert.equal(sharedFromCompanion.status, 'available');
  if (sharedFromCompanion.status === 'available') {
    assert.equal(routeFromDeepLink(sharedFromCompanion.url), '#plan?projects=core&tab=graph');
  }

  // Reject private/unregistered params and traversal on Companion native links.
  for (const bad of [
    'farmslot:///plan?token=secret',
    'farmslot:///copilot?draft=private',
    'farmslot:///workspace/run/run-1/timeline?connect=cfg',
    'farmslot:///drops?gateway=wss%3A%2F%2Fevil.example',
    'farmslot:///native-file?sessionId=s1&executionNodeId=n1&path=..%2Fsecret',
  ]) {
    assert.equal(routeFromDeepLink(bad), null, bad);
  }
});

test('Dock badge clears zero, disconnected and unhydrated counts', () => {
  assert.equal(attentionBadge({ connected: true, ready: true, decisions: 3 }), '3');
  assert.equal(attentionBadge({ connected: true, ready: true, decisions: 0 }), '');
  assert.equal(attentionBadge({ connected: false, ready: true, decisions: 3 }), '');
  assert.equal(attentionBadge({ connected: true, ready: false, decisions: 3 }), '');
});
