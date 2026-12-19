import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { SETTING_KEYS, SETTINGS_SECTION_IDS } from '@farmslot/protocol';

import {
  formatNotificationsFeaturesSummary,
  searchSettings,
  SETTINGS_SEARCH_ENTRIES,
  settingsCategoryForAnchor,
  settingsCategoryForLink,
} from './settings-hub-model';
import { settingAnchorCandidates } from './settings-spotlight-model';

test('search filters straight to individual controls across categories', () => {
  assert.deepEqual(
    searchSettings('tmux').map(({ id, category }) => [id, category]),
    [
      ['session-transport', 'chat-voice'],
      ['terminal-prefix', 'chat-voice'],
    ],
  );
  assert.deepEqual(
    searchSettings('quota').map(({ id, anchor, category }) => [id, anchor, category]),
    [
      ['subscriptions', 'subscriptions', 'quotas-accounts'],
      ['gateway-profiles', 'gateway-profiles', 'quotas-accounts'],
    ],
  );
  // Every word must match; title-prefix hits rank first.
  assert.deepEqual(
    searchSettings('alert sound').map(({ id }) => id),
    ['alert-delivery'],
  );
  assert.equal(searchSettings('Notifications')[0]?.id, 'notifications');
  // Category titles match too, so "workspace" lists every Workspace & System control.
  assert.deepEqual(
    searchSettings('workspace')
      .map(({ id }) => id)
      .sort(),
    ['external-files', 'system'],
  );
  assert.deepEqual(searchSettings('   '), []);
  assert.deepEqual(searchSettings('zzz-no-such-setting'), []);
});

test('each Companion feature flag is its own search result landing on Features', () => {
  const drops = searchSettings('drops');
  assert.equal(drops[0]?.id, 'feature-drops');
  assert.equal(drops[0]?.anchor, 'features');
  assert.equal(drops[0]?.category, 'notifications-features');
  assert.equal(
    new Set(SETTINGS_SEARCH_ENTRIES.map((e) => e.id)).size,
    SETTINGS_SEARCH_ENTRIES.length,
  );
});

test('every deep link opens the category that renders its spotlight anchor', () => {
  assert.equal(
    settingsCategoryForLink('notifications', 'notifications.watchlistOnly'),
    'notifications-features',
  );
  assert.equal(settingsCategoryForLink(undefined, 'dispatch.sessionTransport'), 'chat-voice');
  assert.equal(settingsCategoryForLink('external-files', undefined), 'workspace-system');
  // Command Center-only sections fall back to Daily Preferences in Chat & Voice.
  assert.equal(settingsCategoryForLink('interface', 'ui.density'), 'chat-voice');
  assert.equal(settingsCategoryForLink('bogus', undefined), null);

  for (const section of SETTINGS_SECTION_IDS) {
    const [first] = settingAnchorCandidates(section, undefined);
    assert.ok(first, section);
    assert.equal(settingsCategoryForLink(section, undefined), settingsCategoryForAnchor(first));
  }
  for (const setting of SETTING_KEYS) {
    assert.ok(settingsCategoryForLink(undefined, setting), setting);
  }
});

test('notifications & features hub summary', () => {
  assert.equal(
    formatNotificationsFeaturesSummary({ enabled: true, snoozed: false, enabledFeatureCount: 3 }),
    'Alerts on · 3 features',
  );
  assert.equal(
    formatNotificationsFeaturesSummary({ enabled: true, snoozed: true, enabledFeatureCount: 1 }),
    'Snoozed · 1 feature',
  );
  assert.equal(
    formatNotificationsFeaturesSummary({ enabled: false, snoozed: true, enabledFeatureCount: 0 }),
    'Alerts off · 0 features',
  );
});

test('every search result lands on an anchor the Settings screen renders', () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'components');
  const rendered = new Set(
    readdirSync(dir).flatMap((name) =>
      [...readFileSync(path.join(dir, name), 'utf8').matchAll(/\banchor="([^"]+)"/g)].map(
        (match) => match[1],
      ),
    ),
  );
  for (const entry of SETTINGS_SEARCH_ENTRIES) {
    assert.ok(rendered.has(entry.anchor), `${entry.id} -> ${entry.anchor}`);
  }
});
