import assert from 'node:assert/strict';
import test from 'node:test';

import {
  desktopViewLinkFromUrl,
  resolveCopyCurrentViewLink,
  validViewRoute,
  viewLinkFromRoute,
  viewRouteFromLink,
} from '../src/view-links.mjs';

test('view links preserve safe navigation state and round trip', () => {
  const route = '#runs?projects=core%2Cmobile&file=src%2Fmain.ts';
  const link = viewLinkFromRoute(route);
  assert.equal(link, `farmslot://view/${route}`);
  assert.equal(viewRouteFromLink(link), route);
  assert.equal(validViewRoute('#slot/runner-1?runId=run-1&contextId=ctx-1'), true);
  assert.equal(validViewRoute('#config/pool/macwork'), true);
  assert.equal(validViewRoute('#config/flows/fix-bug/interactive/phase/metamask-farm'), true);
});

test('selected backlog items and status filters are shareable', () => {
  for (const route of [
    '#backlog?projects=farmslot-farm&item=26100923-29a3-46a3-bf0d-8040f9daa80c',
    '#backlog?backlogProject=farmslot-farm&backlogStatus=candidate&item=26100923-29a3-46a3-bf0d-8040f9daa80c&dispatchConfig=1',
    '#backlog?item=26100923-29a3-46a3-bf0d-8040f9daa80c&mode=edit&dispatchConfig=1',
    '#backlog?projects=farmslot-farm&item=26100923-29a3-46a3-bf0d-8040f9daa80c&spec=1',
    '#backlog?item=26100923-29a3-46a3-bf0d-8040f9daa80c&runnerPicker=1&sort=activity&direction=asc',
    '#backlog?create=1&slotSelector=1',
  ]) {
    const link = viewLinkFromRoute(route);
    assert.equal(link, `farmslot://view/${route}`);
    assert.equal(viewRouteFromLink(link), route);
  }
});

test('selected work graph nodes and filters are shareable', () => {
  const route =
    '#work-graphs?workGraphProject=farmslot-farm&graph=wg_test&node=wn_test&wgSort=title&wgDirection=asc';
  const link = viewLinkFromRoute(route);
  assert.equal(link, `farmslot://view/${route}`);
  assert.equal(viewRouteFromLink(link), route);
});

test('run steps, retained reports and family evidence round trip', () => {
  for (const route of [
    '#runs?run=run-1&step=monitor',
    '#runs?runsTab=history&status=failed&run=run-1&step=complete',
    '#run/run-1?artifactRun=run-1&artifact=artifacts%2Freport.md',
    '#family/family-1?run=run-1&gate=max&lightboxIndex=2&lightboxRecipeRunId=recipe-1',
    '#family/family-1?run=run-1&tokens=run&trajectory=all-runs',
  ]) {
    assert.equal(viewLinkFromRoute(route), `farmslot://view/${route}`);
    assert.equal(viewRouteFromLink(`farmslot://view/${route}`), route);
  }
});

test('view links reject credentials, actions and unknown parameters', () => {
  for (const route of [
    '#runs?token=secret',
    '#runs?gateway=wss%3A%2F%2Fevil.example',
    '#runs?approve=1',
    '#doctor?connect=fixture-credentials',
    '#decisions/decision-1',
    '#decisions/decision-1/workspace',
    '#not-a-route',
    '#runs?file=%00secret',
    '#backlog?item=26100923-29a3-46a3-bf0d-8040f9daa80c&token=secret',
  ]) {
    assert.equal(validViewRoute(route), false, route);
    assert.equal(viewLinkFromRoute(route), null, route);
  }
  assert.equal(viewRouteFromLink('farmslot://view/#runs?token=secret'), null);
  assert.equal(viewRouteFromLink('farmslot-dev://view/#runs'), null);
});

test('desktop copy-current-link supports plan, drops, aliases, strips private params and handles OTA skew', () => {
  const origin = 'http://127.0.0.1:4321';
  assert.equal(
    resolveCopyCurrentViewLink(`${origin}/cc/#plan?tab=graph`, origin),
    'farmslot://view/#plan?tab=graph',
  );
  assert.equal(resolveCopyCurrentViewLink(`${origin}/cc/#drops`, origin), 'farmslot://view/#drops');
  assert.equal(
    resolveCopyCurrentViewLink(`${origin}/cc/#drops?drop=drop-42`, origin),
    'farmslot://view/#drops?drop=drop-42',
  );
  assert.equal(
    resolveCopyCurrentViewLink(`${origin}/cc/#sessions`, origin),
    'farmslot://view/#terminal',
  );
  assert.equal(
    resolveCopyCurrentViewLink(`${origin}/cc/#sessions/slot-1`, origin),
    'farmslot://view/#terminal/slot-1',
  );
  assert.equal(
    resolveCopyCurrentViewLink(
      `${origin}/cc/#runs?run=r1&token=secret&connect=cfg&sharedView=1`,
      origin,
    ),
    'farmslot://view/#terminal?kind=run&run=r1',
  );
  assert.equal(
    resolveCopyCurrentViewLink(
      `${origin}/cc/#future-view?otaParam=enabled&token=secret`,
      origin,
      null,
      'farmslot-dev',
    ),
    'farmslot-dev://view/#future-view?otaParam=enabled',
  );
  assert.equal(desktopViewLinkFromUrl(`${origin}/settings`, origin), null);
});

test('desktop copy-current-link surfaces distinct errors for settings, external URLs and unshareable views', () => {
  const origin = 'http://127.0.0.1:4321';
  assert.throws(
    () => resolveCopyCurrentViewLink(`${origin}/settings`, origin),
    /Copy link is only available on Command Center views\./,
  );
  assert.throws(
    () => resolveCopyCurrentViewLink('https://evil.example/cc/#fleet', origin),
    /The current Farmslot view is not available to copy\./,
  );
  assert.throws(
    () => resolveCopyCurrentViewLink(`${origin}/cc/#dev/harness?demo=1`, origin),
    /This view contains URL parameters that cannot be shared\./,
  );
  assert.throws(
    () => resolveCopyCurrentViewLink(`${origin}/cc/#runs?bad$key=1`, origin),
    /This view contains URL parameters that cannot be shared\./,
  );
});
