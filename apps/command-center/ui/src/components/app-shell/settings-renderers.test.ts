import assert from 'node:assert/strict';
import { test } from 'node:test';

import { defaultFeatureFlags } from '@farmslot/protocol';

import { resolveShellHashState } from '../../utils/app-shell-routing.js';

import { settingsTabForRoute } from './settings-renderers.js';

function resolve(hash: string) {
  return resolveShellHashState({
    currentHash: hash,
    access: 'farm',
    connection: 'connected',
    featureFlags: defaultFeatureFlags(),
    defaultRoute: 'fleet',
  });
}

test('#settings and #config open Settings General; #doctor opens its Doctor tab in place', () => {
  for (const [hash, replaced] of [
    ['#settings', '#config'],
    ['#config', undefined],
  ] as const) {
    const result = resolve(hash);
    assert.equal(result.route, 'config', hash);
    // Shell aliases canonicalize so Copy link only emits routes from the shared view-link contract.
    assert.equal(result.replaceHash, replaced, hash);
    assert.equal(
      settingsTabForRoute({ route: 'config', configParam: result.configParam ?? '' }),
      'general',
    );
  }
  const doctor = resolve('#doctor?connect=abc');
  assert.equal(doctor.route, 'doctor');
  assert.equal(doctor.replaceHash, undefined, '#doctor?connect= onboarding links stay intact');
  assert.equal(settingsTabForRoute({ route: 'doctor', configParam: '' }), 'doctor');
});

test('#config/interface and #settings/interface open the Interface & Toolbar tab', () => {
  for (const hash of ['#config/interface', '#settings/interface']) {
    const result = resolve(hash);
    if (hash.startsWith('#settings')) assert.equal(result.replaceHash, '#config/interface');
    assert.equal(result.route, 'config');
    assert.equal(result.configParam, 'interface');
    assert.equal(settingsTabForRoute({ route: 'config', configParam: 'interface' }), 'interface');
  }
  assert.equal(settingsTabForRoute({ route: 'config', configParam: 'pool/mac-1' }), 'general');
});

test('settings links open the tab that renders the setting and canonicalize short forms', () => {
  for (const [hash, configParam, replaced] of [
    [
      '#config?setting=chat.composer.delivery',
      'settings',
      '#config/settings?setting=chat.composer.delivery',
    ],
    ['#settings?section=notifications', 'settings', '#config/settings?section=notifications'],
    ['#config?setting=ui.density', 'interface', '#config/interface?setting=ui.density'],
    ['#config/settings?setting=ui.density', 'interface', '#config/interface?setting=ui.density'],
    ['#config/settings?setting=chat.composer.delivery', 'settings', undefined],
    ['#config/settings?section=quick-asks', 'settings', undefined],
    ['#config?setting=unknown', '', undefined],
    ['#config/pool/mac-1?setting=ui.density', 'pool/mac-1', undefined],
  ] as const) {
    const result = resolve(hash);
    assert.equal(result.route, 'config', hash);
    assert.equal(result.configParam, configParam, hash);
    assert.equal(result.replaceHash, replaced, hash);
  }
});

test('#inbox lands on the Decisions inbox and canonicalizes to #decisions with its gate', () => {
  const result = resolve('#inbox?gate=g-1');
  assert.equal(result.route, 'decisions');
  assert.equal(result.decisionGateParam, 'g-1');
  assert.equal(result.replaceHash, '#decisions?gate=g-1');
});
