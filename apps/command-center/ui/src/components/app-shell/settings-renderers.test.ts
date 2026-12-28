import assert from 'node:assert/strict';
import { test } from 'node:test';

import { defaultFeatureFlags } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';
import { resolveShellHashState } from '../../utils/app-shell-routing.js';
import { createLazyViewRegistry } from '../../utils/lazy-views.js';

import { renderSettingsRoute, settingsTabForRoute } from './settings-renderers.js';

function resolve(hash: string) {
  return resolveShellHashState({
    currentHash: hash,
    access: 'farm',
    connection: 'connected',
    featureFlags: defaultFeatureFlags(),
    defaultRoute: 'fleet',
  });
}

async function createSettingsRegistry(options: { fail?: boolean } = {}) {
  const load = async () => {
    if (options.fail) throw new Error('chunk 404');
  };
  const registry = createLazyViewRegistry<
    'config' | 'doctor' | 'settings-interface' | 'settings-shortcuts' | 'settings-subscriptions'
  >({
    config: { label: 'Settings', load },
    doctor: { label: 'Doctor', load },
    'settings-interface': { label: 'Interface & Toolbar', load },
    'settings-shortcuts': { label: 'Shortcuts', load },
    'settings-subscriptions': { label: 'Subscriptions', load },
  });
  await Promise.all([
    registry.load('config'),
    registry.load('doctor'),
    registry.load('settings-interface'),
    registry.load('settings-shortcuts'),
    registry.load('settings-subscriptions'),
  ]);
  return registry;
}

/** Extract declaration lines inside a CSS rule block, independent of declaration order. */
function cssRuleDeclarations(markup: string, selector: string): Map<string, string> {
  const styleMatch = /<style>([\s\S]*?)<\/style>/.exec(markup);
  assert.ok(styleMatch, 'expected inline <style> block');
  const css = styleMatch[1].replace(/\/\*[\s\S]*?\*\//g, '');
  const declarations = new Map<string, string>();
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1]
      .split(',')
      .map((part) => part.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    if (!selectors.includes(selector)) continue;
    for (const rawDecl of match[2].split(';')) {
      const colon = rawDecl.indexOf(':');
      if (colon < 0) continue;
      const prop = rawDecl.slice(0, colon).trim();
      const value = rawDecl
        .slice(colon + 1)
        .replace(/\s+/g, ' ')
        .trim();
      if (prop) declarations.set(prop, value);
    }
  }
  assert.ok(declarations.size > 0, `expected CSS rule for selector "${selector}"`);
  return declarations;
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

test('#config/shortcuts and #settings/shortcuts open the Shortcuts tab', () => {
  for (const hash of ['#config/shortcuts', '#settings/shortcuts']) {
    const result = resolve(hash);
    if (hash.startsWith('#settings')) assert.equal(result.replaceHash, '#config/shortcuts');
    assert.equal(result.route, 'config');
    assert.equal(result.configParam, 'shortcuts');
    assert.equal(settingsTabForRoute({ route: 'config', configParam: 'shortcuts' }), 'shortcuts');
  }
  const markup = litText(renderSettingsRoute({ route: 'config', configParam: 'shortcuts' }));
  assert.match(markup, /data-testid=settings-tab-shortcuts[^>]*aria-current=page/);
});

test('#inbox lands on the Decisions inbox and canonicalizes to #decisions with its gate', () => {
  const result = resolve('#inbox?gate=g-1');
  assert.equal(result.route, 'decisions');
  assert.equal(result.decisionGateParam, 'g-1');
  assert.equal(result.replaceHash, '#decisions?gate=g-1');
});

test('settings shell bounds height for doctor, config, scrollable interface, and lazy-error states', async () => {
  const registry = await createSettingsRegistry();

  const doctorMarkup = litText(renderSettingsRoute({ route: 'doctor', configParam: '' }, registry));
  const settingsRule = cssRuleDeclarations(doctorMarkup, 'farm-app .fa-settings');
  assert.equal(settingsRule.get('display'), 'flex');
  assert.equal(settingsRule.get('flex-direction'), 'column');
  assert.equal(settingsRule.get('flex'), '1');
  assert.equal(settingsRule.get('height'), '100%');
  assert.equal(settingsRule.get('min-height'), '0');
  assert.equal(settingsRule.get('overflow'), 'hidden');

  const tabsRule = cssRuleDeclarations(doctorMarkup, 'farm-app .fa-settings-tabs');
  assert.equal(tabsRule.get('flex-shrink'), '0');

  const contentRule = cssRuleDeclarations(doctorMarkup, 'farm-app .fa-settings-content');
  assert.equal(contentRule.get('flex'), '1 1 0%');
  assert.equal(contentRule.get('min-height'), '0');
  assert.equal(contentRule.get('overflow'), 'hidden');

  for (const selector of [
    'farm-app .fa-settings-content > gateway-doctor',
    'farm-app .fa-settings-content > config-panel',
  ]) {
    const childRule = cssRuleDeclarations(doctorMarkup, selector);
    assert.equal(childRule.get('flex'), '1 1 0%', selector);
    assert.equal(childRule.get('min-height'), '0', selector);
  }

  const scrollRule = cssRuleDeclarations(doctorMarkup, 'farm-app .fa-settings-scroll');
  assert.equal(scrollRule.get('flex'), '1 1 0%');
  assert.equal(scrollRule.get('min-height'), '0');
  assert.equal(scrollRule.get('width'), '100%');
  assert.equal(scrollRule.get('overflow-y'), 'auto');

  const errorRule = cssRuleDeclarations(
    doctorMarkup,
    'farm-app .fa-settings-content > .fa-lazy-error',
  );
  assert.equal(errorRule.get('flex'), '1 1 0%');
  assert.equal(errorRule.get('min-height'), '0');
  assert.equal(errorRule.get('overflow'), 'auto');
  assert.equal(errorRule.get('overflow-wrap'), 'anywhere');

  assert.match(
    doctorMarkup,
    /class="fa-settings-content"[^>]*>\s*<gateway-doctor><\/gateway-doctor>/,
  );
  assert.doesNotMatch(doctorMarkup, /fa-settings-scroll"[^>]*>\s*<gateway-doctor>/);

  const configMarkup = litText(
    renderSettingsRoute({ route: 'config', configParam: 'pool/mac-1' }, registry),
  );
  assert.match(configMarkup, /class="fa-settings-content"[^>]*>\s*<config-panel/);
  assert.doesNotMatch(configMarkup, /fa-settings-scroll"[^>]*>\s*<config-panel/);

  const interfaceMarkup = litText(
    renderSettingsRoute({ route: 'config', configParam: 'interface' }, registry),
  );
  assert.match(
    interfaceMarkup,
    /class="fa-settings-scroll"[^>]*>\s*<interface-toolbar-settings><\/interface-toolbar-settings>/,
  );
  const shortcutsMarkup = litText(
    renderSettingsRoute({ route: 'config', configParam: 'shortcuts' }, registry),
  );
  assert.match(
    shortcutsMarkup,
    /class="fa-settings-scroll"[^>]*>\s*<keyboard-shortcuts-settings><\/keyboard-shortcuts-settings>/,
  );

  const failedRegistry = await createSettingsRegistry({ fail: true });
  const failedCases = [
    { host: { route: 'doctor', configParam: '' }, key: 'doctor' },
    { host: { route: 'config', configParam: '' }, key: 'config' },
    { host: { route: 'config', configParam: 'interface' }, key: 'settings-interface' },
    { host: { route: 'config', configParam: 'shortcuts' }, key: 'settings-shortcuts' },
  ] as const;
  for (const { host, key } of failedCases) {
    const failedMarkup = litText(renderSettingsRoute(host, failedRegistry));
    assert.match(
      failedMarkup,
      new RegExp(
        `class="fa-settings-content"[^>]*>\\s*<div\\s+class="fa-lazy-error"[^>]*data-lazy-view-error=${key}`,
      ),
      key,
    );
    assert.match(failedMarkup, new RegExp(`data-lazy-view-retry=${key}`), key);
    assert.match(failedMarkup, new RegExp(`data-lazy-view-reload=${key}`), key);
  }
});
