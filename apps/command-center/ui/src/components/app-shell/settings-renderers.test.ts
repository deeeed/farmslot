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
  for (const hash of ['#settings', '#config']) {
    const result = resolve(hash);
    assert.equal(result.route, 'config', hash);
    assert.equal(result.replaceHash, undefined, `${hash} keeps its deep link`);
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
    assert.equal(result.route, 'config');
    assert.equal(result.configParam, 'interface');
    assert.equal(settingsTabForRoute({ route: 'config', configParam: 'interface' }), 'interface');
  }
  assert.equal(settingsTabForRoute({ route: 'config', configParam: 'pool/mac-1' }), 'general');
});

test('#inbox lands on the Decisions inbox keeping its gate selection', () => {
  const result = resolve('#inbox?gate=g-1');
  assert.equal(result.route, 'decisions');
  assert.equal(result.decisionGateParam, 'g-1');
});
