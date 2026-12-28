import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { litText } from '../../testing/lit-text.js';

import type { AppShellHost } from './types.js';

let desktopClient = false;
let insecureContentBlocked = false;
let gatewayUrl = 'ws://localhost:7777';

mock.module('../../desktop-connection.js', {
  namedExports: {
    getDesktopConnection: () => null,
    isDesktopClient: () => desktopClient,
  },
});

mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      authError: null,
      authCredentialKind: 'none',
      connectionState: 'disconnected',
      get gatewayUrl() {
        return gatewayUrl;
      },
      get insecureContentBlocked() {
        return insecureContentBlocked;
      },
      presentedSignInProof: false,
      signInMethods: null,
      connect: () => undefined,
      signIn: async () => undefined,
    },
  },
});

mock.module('./account-renderers.js', {
  namedExports: {
    renderAccountControl: () => '',
  },
});

mock.module('./lazy-panels.js', {
  namedExports: {
    shellLazyPanels: { getState: () => ({ status: 'loaded' }) },
  },
});

const { renderOnboardingScreen } = await import('./auth-renderers.js');

function createHost(
  overrides: Partial<Pick<AppShellHost, 'onboardingConnectInput' | 'onboardingError'>> = {},
): AppShellHost {
  return {
    onboardingConnectInput: '',
    onboardingError: '',
    ...overrides,
  } as AppShellHost;
}

test('hosted onboarding screen shows neutral team setup and gateway connect steps without dev repo commands', () => {
  desktopClient = false;
  insecureContentBlocked = false;
  gatewayUrl = 'ws://localhost:7777';
  const rendered = litText(renderOnboardingScreen(createHost()));

  assert.match(rendered, /Connect Command Center to a Farmslot gateway/);
  assert.match(rendered, /1\. Install with your team setup/);
  assert.match(rendered, /team pack bootstrapper or installer/);
  assert.match(rendered, /connect link or\s+gateway URL/);
  assert.match(rendered, /2\. Start or check your gateway/);
  assert.match(rendered, /<pre>farmslot up<\/pre>/);
  assert.match(rendered, /<code>farmslot doctor<\/code>/);
  assert.match(rendered, /3\. Connect this browser/);
  assert.match(rendered, /gateway token or password/);
  assert.match(rendered, /https:\/\/farmslot\.io\/cc#connect=\.\.\./);
  assert.match(rendered, /<gateway-switcher/);

  assert.doesNotMatch(rendered, /deeeed\/farmslot\/main\/install\.sh/);
  assert.doesNotMatch(rendered, /curl -fsSL/);
  assert.doesNotMatch(rendered, /bash scripts\/dev\.sh/);
});

test('hosted onboarding screen renders inline error and embedded styles cleanly', () => {
  desktopClient = false;
  const rendered = litText(
    renderOnboardingScreen(createHost({ onboardingError: 'Invalid gateway URL' }), true),
  );

  assert.match(rendered, /<div class="onboarding-error">Invalid gateway URL<\/div>/);
  assert.doesNotMatch(rendered, /deeeed\/farmslot\/main\/install\.sh/);
  assert.doesNotMatch(rendered, /bash scripts\/dev\.sh/);
});

test('desktop onboarding screen renders connection settings shortcut without web install cards', () => {
  desktopClient = true;
  const rendered = litText(renderOnboardingScreen(createHost()));

  assert.match(rendered, /Open connection settings/);
  assert.match(rendered, /<gateway-switcher/);
  assert.doesNotMatch(rendered, /Install with your team setup/);
  assert.doesNotMatch(rendered, /deeeed\/farmslot\/main\/install\.sh/);
  desktopClient = false;
});
