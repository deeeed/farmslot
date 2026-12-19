import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  type InteractiveCardTarget,
  SETTING_KEYS,
  SETTING_SECTIONS,
  SETTINGS_SECTION_IDS,
} from '@farmslot/protocol';

import { redirectSystemPath } from '../../app/+native-intent';
import { openCompanionCardTarget } from '../native-conversation/open-companion-card-target';

import { useSettingsLinkStore } from './settings-link-store';
import {
  pickSettingAnchor,
  settingAnchorCandidates,
  type SettingAnchorId,
  spotlightScrollOffset,
} from './settings-spotlight-model';

function pushed(target: InteractiveCardTarget): unknown {
  const calls: unknown[] = [];
  openCompanionCardTarget({ push: (href) => calls.push(href) }, target);
  assert.equal(calls.length, 1);
  return calls[0];
}

test('settings card targets forward section and setting to the Settings tab', () => {
  assert.deepEqual(pushed({ view: 'settings', setting: 'notifications.watchlistOnly' }), {
    pathname: '/(tabs)/settings',
    params: { section: 'notifications', setting: 'notifications.watchlistOnly' },
  });
  assert.deepEqual(pushed({ view: 'settings', section: 'quick-asks' }), {
    pathname: '/(tabs)/settings',
    params: { section: 'quick-asks' },
  });
  assert.deepEqual(pushed({ view: 'settings' }), {
    pathname: '/(tabs)/settings',
    params: undefined,
  });
});

test('every opened settings link replays the highlight, and other links do not', async () => {
  const opened = () => useSettingsLinkStore.getState().opened;
  const start = opened();
  pushed({ view: 'settings', setting: 'notifications.watchlistOnly' });
  pushed({ view: 'settings', setting: 'notifications.watchlistOnly' });
  assert.equal(opened(), start + 2);

  const link = 'farmslot://view/#config/settings?setting=notifications.watchlistOnly&machines=m1';
  assert.equal(
    await redirectSystemPath({ path: link, initial: false }),
    '/(tabs)/settings?section=notifications&setting=notifications.watchlistOnly&machines=m1',
  );
  await redirectSystemPath({ path: 'farmslot:///settings?section=features', initial: false });
  assert.equal(opened(), start + 4);

  pushed({ view: 'backlog' });
  await redirectSystemPath({ path: 'farmslot://view/#runs?run=r1', initial: false });
  assert.equal(opened(), start + 4);
});

test('Companion rows are highlighted exactly and desktop-only settings open a nearby section', () => {
  const first = (setting: string) => settingAnchorCandidates(undefined, setting)[0];
  assert.equal(first('notifications.watchlistOnly'), 'notifications.watchlistOnly');
  assert.equal(first('dispatch.sessionTransport'), 'dispatch.sessionTransport');
  assert.equal(first('notifications.sound'), 'notifications.enabled');
  assert.equal(first('notifications.background'), 'notifications');
  assert.equal(first('ui.showAccountProfiles'), 'dispatch');
  assert.equal(first('chat.composer.delivery'), 'daily-preferences');
  assert.equal(first('ui.density'), 'daily-preferences');
  assert.deepEqual(settingAnchorCandidates('features', 'from.a.newer.card'), [
    'features',
    'daily-preferences',
  ]);
  assert.deepEqual(settingAnchorCandidates(undefined, undefined), []);
  assert.deepEqual(settingAnchorCandidates('nope', ['nope']), []);
});

test('every registered target starts at an anchor the Settings screen renders', () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const rendered = new Set<string>();
  for (const name of readdirSync(path.join(root, 'components'))) {
    const source = readFileSync(path.join(root, 'components', name), 'utf8');
    for (const match of source.matchAll(/\banchor="([^"]+)"/g)) rendered.add(match[1] ?? '');
  }
  for (const [section, setting] of [
    ...SETTING_KEYS.map((key) => [SETTING_SECTIONS[key], key] as const),
    ...SETTINGS_SECTION_IDS.map((id) => [id, undefined] as const),
  ]) {
    const [anchor] = settingAnchorCandidates(section, setting);
    assert.ok(anchor && rendered.has(anchor), `${setting ?? section} -> ${anchor}`);
  }
});

test('a link waits for its exact anchor, then settles for the nearest one on screen', () => {
  const candidates = settingAnchorCandidates(undefined, 'dispatch.sessionTransport');
  const onScreen =
    (...ids: SettingAnchorId[]) =>
    (id: SettingAnchorId) =>
      ids.includes(id);
  assert.equal(pickSettingAnchor(candidates, onScreen('daily-preferences'), false), undefined);
  assert.equal(
    pickSettingAnchor(candidates, onScreen('daily-preferences'), true),
    'daily-preferences',
  );
  assert.equal(
    pickSettingAnchor(
      candidates,
      onScreen('daily-preferences', 'dispatch', 'dispatch.sessionTransport'),
      false,
    ),
    'dispatch.sessionTransport',
  );
  assert.equal(pickSettingAnchor(candidates, onScreen(), true), undefined);
});

test('rows are centred, tall sections stay below the header, and the top is never overscrolled', () => {
  const viewport = { viewportTop: 50, viewportHeight: 800 };
  assert.equal(
    spotlightScrollOffset({ ...viewport, scrollY: 200, anchorTop: 1050, anchorHeight: 60 }),
    830,
  );
  assert.equal(
    spotlightScrollOffset({ ...viewport, scrollY: 0, anchorTop: 1050, anchorHeight: 1200 }),
    880,
  );
  assert.equal(
    spotlightScrollOffset({ ...viewport, scrollY: 0, anchorTop: 90, anchorHeight: 60 }),
    0,
  );
});
