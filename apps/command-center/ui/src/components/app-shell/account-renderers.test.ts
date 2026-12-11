import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { litBinding, litBindings, litText } from '../../testing/lit-text.js';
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
  _sidebarExpanded: false,
  _sidebarWidth: 240,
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

async function failedRender(): Promise<unknown> {
  reset();
  failLoad = true;
  await toggle(true);
  return renderAccountControl(shellHost);
}

test('chunk failure overlays the error out of flow so the account slot keeps its size', async () => {
  const rendered = await failedRender();
  const text = litText(rendered);
  assert.match(text, /class="fa-account-error"/);
  assert.match(text, /\.fa-account-error \{\s*position: fixed;/);
  assert.match(String(litBinding(rendered, 'style=')), /^left: max\(8px, min\(56px, /);
  shellHost._sidebarExpanded = true;
  // An expanded sidebar caps the offset at the window width minus the overlay, so it stays on screen.
  assert.match(
    String(litBinding(renderAccountControl(shellHost), 'style=')),
    /^left: max\(8px, min\(248px, calc\(100vw - 148px\)\)\); max-width: calc\(100vw - /,
  );
  shellHost._sidebarExpanded = false;
});

test('retry reloads the chunk after a failure', async () => {
  const rendered = await failedRender();
  failLoad = false;
  const [retry] = litBindings(rendered, '@click=');
  assert.equal(typeof retry, 'function');
  (retry as () => void)();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(loadCalls, 2);
  assert.equal(registry.getState('account-menu').status, 'loaded');
});

test('reload refreshes the page when a redeploy removed the old chunk', async () => {
  const rendered = await failedRender();
  const reload = mock.fn();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { value: { reload }, configurable: true });
  try {
    const [, reloadClick] = litBindings(rendered, '@click=');
    (reloadClick as () => void)();
  } finally {
    if (original) Object.defineProperty(globalThis, 'location', original);
    else Reflect.deleteProperty(globalThis, 'location');
  }
  assert.equal(reload.mock.callCount(), 1);
  assert.equal(loadCalls, 1);
});
