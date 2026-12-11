import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { litBinding, litText } from '../../testing/lit-text.js';
import { createLazyViewRegistry } from '../../utils/lazy-views.js';

import type { AppShellHost } from './types.js';

let loadCalls = 0;
let failLoad = false;

const registry = createLazyViewRegistry<'account-menu'>({
  'account-menu': {
    label: 'Account Menu',
    load: async () => {
      loadCalls += 1;
      if (failLoad) throw new Error('chunk 404');
    },
  },
});

mock.module('./lazy-panels.js', { namedExports: { shellLazyPanels: registry } });
mock.module('../../resource-cache.js', {
  namedExports: { dismissDeletedDraftNotice: () => undefined, getDeletedDraftCount: () => 0 },
});

const { renderAccountControl } = await import('./account-renderers.js');

let updates = 0;
const shellHost = {
  requestUpdate: () => {
    updates += 1;
  },
} as AppShellHost;

function toggle(open: boolean): Promise<void> {
  const handler = litBinding(renderAccountControl(shellHost), '@toggle=');
  assert.equal(typeof handler, 'function');
  (handler as (event: { currentTarget: { open: boolean } }) => void)({ currentTarget: { open } });
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function reset(): void {
  registry.resetForTests();
  loadCalls = 0;
  updates = 0;
  failLoad = false;
}

test('closed account menu renders without fetching the menu chunk', async () => {
  reset();
  renderAccountControl(shellHost);
  renderAccountControl(shellHost);
  await toggle(false);
  assert.equal(loadCalls, 0);
  assert.equal(registry.getState('account-menu').status, 'idle');
});

test('opening the account menu fetches the chunk once and re-renders', async () => {
  reset();
  await toggle(true);
  assert.equal(loadCalls, 1);
  assert.equal(registry.getState('account-menu').status, 'loaded');
  assert.ok(updates >= 1);
  await toggle(true);
  assert.equal(loadCalls, 1);
});

test('chunk failure renders a compact retry that reloads the chunk', async () => {
  reset();
  failLoad = true;
  await toggle(true);
  const rendered = renderAccountControl(shellHost);
  const text = litText(rendered);
  assert.match(text, /class="fa-account-retry"/);
  assert.doesNotMatch(text, /fa-lazy-error|If Command Center was recently/);
  failLoad = false;
  const retry = litBinding(rendered, '@click=');
  assert.equal(typeof retry, 'function');
  (retry as () => void)();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(loadCalls, 2);
  assert.equal(registry.getState('account-menu').status, 'loaded');
});
