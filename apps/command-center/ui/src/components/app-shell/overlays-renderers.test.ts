import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { html } from 'lit';

import { litBindings, litText } from '../../testing/lit-text.js';
import { createLazyViewRegistry } from '../../utils/lazy-views.js';

import { resetLazyModalBridgesForTests, setLoadedPairingModule } from './lazy-modal-bridges.js';
import type { AppShellHost } from './types.js';

mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      authError: null,
      authCredentialKind: 'none',
      connectionState: 'disconnected',
      connect: () => undefined,
      disconnect: () => undefined,
      on: () => () => undefined,
      request: async () => ({}),
    },
  },
});

const { openLazyPairingPanel, renderLazyPairingPanel } = await import('./overlays-renderers.js');

test('pairing overlay retries failed chunk load and invokes openPairingPanel only while still open', async () => {
  resetLazyModalBridgesForTests();
  let attempt = 0;
  let openCalls = 0;
  const registry = createLazyViewRegistry({
    pairing: {
      label: 'Gateway Connection',
      load: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('network hiccup');
        setLoadedPairingModule({
          openPairingPanel: () => {
            openCalls += 1;
          },
          renderPairingPanel: () => html`<div data-testid="pairing-ready">Pairing Ready</div>`,
        });
      },
    },
  });

  const host: AppShellHost = Object.assign(Object.create(null), { pairingOpen: false });
  openLazyPairingPanel(host, registry);
  assert.equal(host.pairingOpen, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(openCalls, 0);
  assert.equal(registry.getState('pairing').status, 'error');

  const errorTemplate = renderLazyPairingPanel(host, registry);
  assert.match(litText(errorTemplate), /network hiccup/);
  const retryClick = litBindings(errorTemplate, '@click=')[3];
  assert.equal(typeof retryClick, 'function');

  (retryClick as () => void)();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(openCalls, 1, 'initializes pairing form and status after retry recovers');

  const readyTemplate = renderLazyPairingPanel(host, registry);
  assert.match(litText(readyTemplate), /Pairing Ready/);

  // Closing the modal before a retry resolves must not re-initialize pairing.
  resetLazyModalBridgesForTests();
  registry.resetForTests();
  attempt = 0;
  openCalls = 0;
  openLazyPairingPanel(host, registry);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const secondErrorTemplate = renderLazyPairingPanel(host, registry);
  const secondRetryClick = litBindings(secondErrorTemplate, '@click=')[3];
  assert.equal(typeof secondRetryClick, 'function');
  (secondRetryClick as () => void)();
  host.pairingOpen = false;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(
    openCalls,
    0,
    'skips openPairingPanel when user closed overlay before retry settled',
  );

  resetLazyModalBridgesForTests();
});
