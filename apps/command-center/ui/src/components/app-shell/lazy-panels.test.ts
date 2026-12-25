import assert from 'node:assert/strict';
import test from 'node:test';

import type { ShellRoute } from '../app-shell-nav-model.js';

import {
  getLoadedCommandPaletteBuilder,
  getLoadedCopilotOverlayDrawerModule,
  getLoadedPairingModule,
  getLoadedVersionDetailsModule,
  resetLazyModalBridgesForTests,
} from './lazy-modal-bridges.js';
import {
  lazyPanelKeyForRoute,
  preloadShellRoutePanel,
  type ShellLazyPanelKey,
  shellLazyPanels,
} from './lazy-panels.js';

test('maps every shell route to its lazy panel key', () => {
  assert.equal(lazyPanelKeyForRoute('onboarding'), null);
  assert.equal(lazyPanelKeyForRoute('dev'), null);

  assert.equal(lazyPanelKeyForRoute('terminal'), 'terminal-split');
  assert.equal(lazyPanelKeyForRoute('terminal', 'new-session'), 'terminal-launch');

  const expected: Array<[ShellRoute, string]> = [
    ['fleet', 'fleet'],
    ['copilot', 'copilot'],
    ['native', 'native'],
    ['devices', 'devices'],
    ['dispatch', 'dispatch'],
    ['plan', 'plan'],
    ['roadmap', 'plan'],
    ['backlog', 'plan'],
    ['work-graphs', 'plan'],
    ['prs', 'prs'],
    ['decisions', 'decisions'],
    ['runs', 'runs'],
    ['drops', 'drops'],
    ['run', 'run'],
    ['family', 'family'],
    ['run-compare', 'run-compare'],
    ['evals', 'evals'],
    ['finetune', 'finetune'],
    ['intelligence', 'intelligence'],
    ['analytics', 'analytics'],
    ['config', 'config'],
    ['doctor', 'doctor'],
    ['slot', 'slot'],
  ];
  for (const [route, key] of expected) {
    assert.equal(lazyPanelKeyForRoute(route), key, `route ${route}`);
  }
});

test('registers on-demand shell modals and conditional chrome as idle lazy entries on boot', () => {
  shellLazyPanels.resetForTests();
  resetLazyModalBridgesForTests();

  const onDemandKeys: readonly ShellLazyPanelKey[] = [
    'command-palette',
    'whats-new',
    'pairing',
    'version-details',
    'quick-actions-menu',
    'copilot-overlay-drawer',
    'update-banner',
    'file-transfer-banner',
  ];

  for (const key of onDemandKeys) {
    assert.equal(shellLazyPanels.getState(key).status, 'idle', `${key} starts idle`);
    assert.ok(shellLazyPanels.getLabel(key).length > 0, `${key} has a display label`);
  }

  assert.equal(getLoadedPairingModule(), null);
  assert.equal(getLoadedVersionDetailsModule(), null);
  assert.equal(getLoadedCopilotOverlayDrawerModule(), null);
  assert.equal(getLoadedCommandPaletteBuilder(), null);
});

test('preloads no route panel before a workspace is known', () => {
  shellLazyPanels.resetForTests();
  preloadShellRoutePanel({ route: 'fleet', terminalLaunchParam: '', shownWorkspaceAccess: 'none' });
  assert.equal(shellLazyPanels.getState('fleet').status, 'idle');
});

test('the decisions route panel loads and fails under its Needs You label', () => {
  assert.equal(shellLazyPanels.getLabel('decisions'), 'Needs You');
});
