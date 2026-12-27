import assert from 'node:assert/strict';
import test from 'node:test';

import { viewLinkFromRoute } from '@farmslot/protocol/surfaces/view-links';

import { redirectSystemPath } from '../app/+native-intent';
import { PLAN_GRAPH_FIELD, PLAN_TAB_FIELD } from '../features/planning/plan-model';

test('redirectSystemPath maps Desktop Copy link URLs to matching Companion routes and strips private params', () => {
  const cases: Array<[string, string]> = [
    ['farmslot://view/#plan?tab=graph&projects=core', '/(tabs)/plan?tab=graph&projects=core'],
    ['farmslot-development://view/#drops?drop=drop-42&q=board', '/drops?drop=drop-42&q=board'],
    ['farmslot-preview://view/#clipboard?drop=drop-9', '/drops?drop=drop-9'],
    [
      'farmslot://view/#copilot?projects=core&token=secret&draft=private',
      '/(tabs)/copilot?projects=core',
    ],
    [
      'farmslot://view/#work-graphs?graph=wg_1&node=wn_2',
      '/(tabs)/plan?tab=graph&graph=wg_1&node=wn_2',
    ],
    ['farmslot://view/#prs?prSection=automation&prTab=rules', '/pr-automation?prTab=rules'],
    ['farmslot://view/#terminal?machines=mini', '/(tabs)/workers?machines=mini'],
    [
      'farmslot://view/#sessions/slot-1?session=host',
      '/workspace/slot/slot-1/terminal?session=host',
    ],
    [
      'farmslot://view/#native?sessionId=s1&executionNodeId=n1&nativeFile=src%2Fapp.ts&nativeFileView=source&nativeMarkdownView=raw',
      '/native-file?sessionId=s1&executionNodeId=n1&path=src%2Fapp.ts&nativeMarkdownView=raw',
    ],
    [
      'farmslot://view/#run/run-1?panel=timeline&round=r1&connect=evil&sharedView=1',
      '/workspace/run/run-1/timeline?round=r1',
    ],
    [
      'farmslot://view/#run/run-1?panel=evidence&tab=evidence&artifactRun=run-1&artifact=captures%2Fafter.png&artifactAc=AC-1',
      '/evidence/run-1?evidence=captures%2Fafter.png&ac=AC-1&recipeRun=decision-evidence',
    ],
    ['farmslot://view/#slot/slot-1?runId=run-1', '/workspace/slot/slot-1/slot?runId=run-1'],
    ['farmslot://view/#decisions?gate=dec-1', '/decision/dec-1'],
    [
      'farmslot://view/#analytics?view=ops&range=30d&project=core&token=secret',
      '/analytics?view=ops&range=30d&project=core',
    ],
    ['/view/#fleet?projects=core&machines=macpro', '/(tabs)/fleet?projects=core&machines=macpro'],
  ];

  for (const [incoming, expected] of cases) {
    assert.equal(redirectSystemPath({ path: incoming, initial: true }), expected, incoming);
    assert.equal(redirectSystemPath({ path: incoming, initial: false }), expected, incoming);
  }

  // Round-trip from protocol viewLinkFromRoute output.
  const desktopLink = viewLinkFromRoute('#plan?tab=ideas&projects=core');
  assert.ok(desktopLink);
  assert.equal(
    redirectSystemPath({ path: desktopLink, initial: true }),
    '/(tabs)/plan?tab=ideas&projects=core',
  );
});

test('redirectSystemPath falls back safely to root on unknown, CC-only, or malformed view links', () => {
  for (const invalidOrUnmapped of [
    'farmslot://view/#intelligence?projects=core&token=secret',
    'farmslot://view/#finetune?tab=sft',
    'farmslot://view/#unknown-route?token=secret',
    'farmslot://view/#onboarding',
    'farmslot://view/#dev/harness',
    'farmslot://view/#runs?gateway=wss%3A%2F%2Fevil.example',
    'farmslot://view/',
    'farmslot://view',
    'evil://view/#fleet',
    '',
  ]) {
    assert.equal(
      redirectSystemPath({ path: invalidOrUnmapped, initial: true }),
      '/',
      invalidOrUnmapped,
    );
  }
});

test('a Command Center Home link opens Home with its view, and a Fleet link stays on Fleet', () => {
  const open = (path: string) => redirectSystemPath({ path, initial: true });
  assert.equal(open('farmslot://view/#home'), '/(tabs)/home');
  assert.equal(open('farmslot://view/#home?projects=core'), '/(tabs)/home?projects=core');
  assert.equal(open('farmslot://view/#fleet'), '/(tabs)/fleet');
});

test('redirectSystemPath leaves non-view native links and dev client URLs untouched', () => {
  for (const passthrough of [
    'farmslot-development://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8081',
    'farmslot://pair?payload=eyJ2IjoxfQ%3D%3D',
    'farmslot:///workspace/run/run-1/timeline?round=r1',
    'farmslot:///plan?tab=graph',
    '/(tabs)/runs',
  ]) {
    assert.equal(
      redirectSystemPath({ path: passthrough, initial: false }),
      passthrough,
      passthrough,
    );
  }
});

test('drop view intents retain the selected artifact', () => {
  for (const path of ['farmslot://view/#drops?drop=board', '/drops/board', '/clips/board'])
    assert.equal(redirectSystemPath({ path, initial: true }), '/drops?drop=board');
});

test('graph deep links preserve and restore focused graph selection in Companion Plan view state', () => {
  for (const incoming of [
    'farmslot://view/#work-graphs?graph=wg_1&node=wn_2',
    'farmslot://view/#plan?graph=wg_1&view=dag',
  ]) {
    const redirected = redirectSystemPath({ path: incoming, initial: true });
    if (typeof redirected !== 'string') assert.fail(`Expected string redirect for ${incoming}`);
    assert.ok(redirected.startsWith('/(tabs)/plan?'), incoming);
    const params = new URLSearchParams(redirected.split('?')[1] ?? '');
    assert.equal(PLAN_TAB_FIELD.read(params), 'graph', incoming);
    assert.equal(PLAN_GRAPH_FIELD.read(params), 'wg_1', incoming);
  }
});
