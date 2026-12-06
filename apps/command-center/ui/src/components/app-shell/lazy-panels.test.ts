import assert from 'node:assert/strict';
import test from 'node:test';

import type { ShellRoute } from '../app-shell-nav-model.js';

import { lazyPanelKeyForRoute } from './lazy-panels.js';

test('maps every non-default shell route to its lazy panel key while keeping fleet eager', () => {
  assert.equal(lazyPanelKeyForRoute('fleet'), null);
  assert.equal(lazyPanelKeyForRoute('onboarding'), null);
  assert.equal(lazyPanelKeyForRoute('dev'), null);

  assert.equal(lazyPanelKeyForRoute('terminal'), 'terminal-split');
  assert.equal(lazyPanelKeyForRoute('terminal', 'new-session'), 'terminal-launch');

  const expected: Array<[ShellRoute, string]> = [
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
