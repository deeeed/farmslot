import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isSettingsSectionId,
  parseInteractiveCards,
  readSettingsTarget,
  resolveCommandCenterCardTarget,
  resolveCompanionCardTarget,
  SETTING_KEYS,
  SETTING_SECTIONS,
  SETTINGS_SECTION_IDS,
  SETTINGS_VIEW_FIELDS,
  validateInteractiveCardTarget,
} from '../src/index.js';
import {
  companionRouteFromViewRoute,
  resolveSharedViewLink,
  validViewRoute,
  VIEW_QUERY_PARAMETERS,
  viewRouteFromCompanionLink,
} from '../src/surfaces/view-links.js';

test('the registry covers the required keys and every key names a real section', () => {
  for (const key of [
    'chat.composer.delivery',
    'chat.composer.shortcut',
    'ui.showAccountProfiles',
  ] as const) {
    assert.ok(SETTING_KEYS.includes(key), key);
  }
  assert.ok(SETTINGS_SECTION_IDS.includes('notifications'));
  for (const key of SETTING_KEYS) assert.ok(isSettingsSectionId(SETTING_SECTIONS[key]), key);
  assert.ok(VIEW_QUERY_PARAMETERS.has(SETTINGS_VIEW_FIELDS.section.key));
  assert.ok(VIEW_QUERY_PARAMETERS.has(SETTINGS_VIEW_FIELDS.setting.key));
});

test('card targets accept registered settings and reject everything else', () => {
  for (const target of [
    { view: 'settings' },
    { view: 'settings', section: 'notifications' },
    { view: 'settings', setting: 'chat.composer.delivery' },
    { view: 'settings', section: 'chat-composer', setting: 'chat.composer.delivery' },
  ]) {
    assert.deepEqual(validateInteractiveCardTarget(target), target);
  }
  for (const extra of [
    { setting: 'chat.composer.unknown' },
    { setting: 'toString' },
    { setting: '' },
    { setting: null },
    { section: 'nope' },
    { section: null },
    { section: null, setting: 'chat.composer.delivery' },
    { section: 'dispatch', setting: null },
    { section: 'dispatch', setting: 'chat.composer.delivery' },
    { section: 'chat-composer', setting: 'nope' },
    { section: 'dispatch', value: 'queue' },
  ]) {
    assert.equal(
      validateInteractiveCardTarget({ view: 'settings', ...extra }),
      null,
      JSON.stringify(extra),
    );
  }
});

test('a navigate card with a setting parses, and an unknown setting falls back to markdown', () => {
  const card = (setting: string) =>
    [
      '```farmslot-card',
      JSON.stringify({
        version: 1,
        kind: 'navigate',
        title: 'Change composer delivery',
        links: [{ label: 'Open setting', target: { view: 'settings', setting } }],
      }),
      '```',
    ].join('\n');
  assert.equal(parseInteractiveCards(card('chat.composer.delivery'))[0]?.type, 'card');
  assert.equal(parseInteractiveCards(card('chat.composer.nope'))[0]?.type, 'markdown');
});

test('every registered target resolves to a canonical route on both surfaces and round-trips', () => {
  const targets = [
    ...SETTING_KEYS.map((setting) => ({ section: SETTING_SECTIONS[setting], setting })),
    ...SETTINGS_SECTION_IDS.map((section) => ({ section })),
  ];
  for (const target of targets) {
    const hash = resolveCommandCenterCardTarget({ view: 'settings', ...target });
    assert.ok(validViewRoute(hash), hash);
    assert.deepEqual(readSettingsTarget(new URLSearchParams(hash.split('?')[1])), target);
    assert.deepEqual(resolveCompanionCardTarget({ view: 'settings', ...target }), {
      pathname: '/(tabs)/settings',
      params: { ...target },
    });
    const companion = companionRouteFromViewRoute(hash);
    assert.equal(companion, `/(tabs)/settings?${new URLSearchParams({ ...target })}`);
    const native = companion?.replace('/(tabs)', '');
    assert.equal(viewRouteFromCompanionLink(`farmslot://${native}`), hash);
  }
  assert.equal(
    resolveCommandCenterCardTarget({ view: 'settings', setting: 'chat.composer.delivery' }),
    '#config/settings?setting=chat.composer.delivery',
  );
  assert.equal(
    resolveCommandCenterCardTarget({ view: 'settings', setting: 'ui.density' }),
    '#config/interface?setting=ui.density',
  );
});

test('a settings link keeps its project and machine filters on both surfaces', () => {
  const hash =
    '#config/settings?setting=notifications.watchlistOnly&projects=farmslot-farm&machines=mac-1';
  const companion = companionRouteFromViewRoute(`${hash}&token=secret`);
  const url = new URL(companion ?? '', 'https://companion.example');
  assert.equal(url.pathname, '/(tabs)/settings');
  const params = Object.fromEntries(url.searchParams);
  assert.deepEqual(params, {
    section: 'notifications',
    setting: 'notifications.watchlistOnly',
    projects: 'farmslot-farm',
    machines: 'mac-1',
  });
  // Companion shares its current route, so the target it opened with must resolve again.
  const shared = resolveSharedViewLink(
    { companion: { pathname: '/settings', params } },
    'https://farm.example',
  );
  assert.ok(shared.status === 'available');
  const back = new URLSearchParams(shared.route.split('?')[1]);
  assert.deepEqual(Object.fromEntries(back), {
    setting: 'notifications.watchlistOnly',
    projects: 'farmslot-farm',
    machines: 'mac-1',
  });
});

test('links read leniently: a known setting wins and an unknown one opens its section', () => {
  const read = (query: string) => readSettingsTarget(new URLSearchParams(query));
  const delivery = { section: 'chat-composer', setting: 'chat.composer.delivery' };
  assert.deepEqual(read('setting=chat.composer.delivery&section=dispatch'), delivery);
  assert.deepEqual(read('setting=future.key&section=dispatch'), { section: 'dispatch' });
  assert.equal(read('setting=future.key'), null);
  assert.equal(read(''), null);
});

test('config routes without a settings target stay Command Center-only', () => {
  for (const route of ['#config', '#config/settings', '#config/pool/mac-1', '#config?setting=x']) {
    assert.equal(companionRouteFromViewRoute(route), null, route);
  }
  const link = resolveSharedViewLink(
    { companion: { pathname: '/settings', params: { setting: 'ui.showAccountProfiles' } } },
    'https://farm.example',
  );
  assert.equal(
    link.status === 'available' && link.route,
    '#config/settings?setting=ui.showAccountProfiles',
  );
});
