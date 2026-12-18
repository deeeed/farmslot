import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { defaultQuickAskConfig, type FeatureFlagsMap } from '@farmslot/protocol';

import { litBinding, litBindings, litButtonClick, litText } from '../../testing/lit-text.js';

import type { AppShellHost } from './types.js';

const ALL_ENABLED_FLAGS: FeatureFlagsMap = {
  copilot: true,
  copilotOverlay: true,
  devices: true,
  drops: true,
  alphaFeatures: true,
};

const navigatedHashes: string[] = [];
const gatewayRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
let gatewayRequestError: Error | null = null;
let mockLocationHash = '#fleet';

mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      authError: null,
      authCredentialKind: 'none',
      connectionState: 'connected',
      workspaceAccess: 'farm',
      isGlobalAdmin: false,
      connect: () => undefined,
      disconnect: () => undefined,
      on: () => () => undefined,
      request: async (method: string, params?: unknown) => {
        gatewayRequests.push({ method, params: (params ?? {}) as Record<string, unknown> });
        if (gatewayRequestError) throw gatewayRequestError;
        return {};
      },
    },
  },
});

mock.module('./lazy-panels.js', {
  namedExports: {
    shellLazyPanels: {
      getState: () => ({ status: 'loaded' as const }),
      getLabel: () => 'Co-Pilot',
      load: async () => true,
      retry: async () => true,
      subscribe: () => () => undefined,
    },
    preloadShellRoutePanel: () => undefined,
  },
});

mock.module('../../utils/url-state.js', {
  namedExports: {
    navigateHash: (destination: string) => {
      navigatedHashes.push(destination);
      mockLocationHash = destination.startsWith('#') ? destination : `#${destination}`;
    },
    buildHash: (route: string, params?: URLSearchParams) => {
      const query = params?.toString() ?? '';
      return `#${route}${query ? `?${query}` : ''}`;
    },
    hashParams: (hash = mockLocationHash) => {
      const queryIndex = hash.indexOf('?');
      return new URLSearchParams(queryIndex >= 0 ? hash.slice(queryIndex + 1) : '');
    },
    prepareNavigationLink: () => null,
  },
});

mock.module('./navigation-controller.js', {
  namedExports: {
    applyShellHash: (host: AppShellHost) => {
      if (mockLocationHash.startsWith('#config/')) {
        host.route = 'config';
        host.configParam = mockLocationHash.slice('#config/'.length).split('?')[0] ?? '';
      } else if (mockLocationHash.startsWith('#copilot')) {
        host.route = 'copilot';
        host.copilotOverlayOpen = false;
      }
    },
  },
});

const { renderCopilotOverlayDrawer } = await import('./copilot-overlay-drawer.js');
const { openFullCopilot, openQuickAsksSettings, setCopilotOverlayOpen } =
  await import('./copilot-controller.js');

function makeHost(overrides: Partial<AppShellHost> = {}): AppShellHost {
  return Object.assign(Object.create(null), {
    route: 'fleet',
    slotParam: '',
    runParam: '',
    familyParam: '',
    decisionGateParam: '',
    configParam: '',
    globalFilters: { machines: [], projects: [] },
    featureFlags: ALL_ENABLED_FLAGS,
    quickAskConfig: defaultQuickAskConfig(),
    copilotOverlayOpen: true,
    copilotOverlayIncludeContext: true,
    copilotOverlayCopyState: 'idle',
    updateComplete: Promise.resolve(true),
    querySelector: () => null,
    ...overrides,
  }) as AppShellHost;
}

function withLocation<T>(hash: string, fn: () => T): T {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: {
      hash,
      href: `http://localhost:5174/${hash}`,
      hostname: 'localhost',
    },
  });
  try {
    return fn();
  } finally {
    if (prevDescriptor) {
      Object.defineProperty(globalThis, 'location', prevDescriptor);
    } else {
      delete (globalThis as { location?: unknown }).location;
    }
  }
}

test('copilot overlay drawer renders a non-blocking transparent wrapper without click-outside dismissal', () => {
  const host = makeHost({ route: 'fleet', copilotOverlayOpen: true });
  const template = withLocation('#fleet', () => renderCopilotOverlayDrawer(host));
  const rendered = litText(template);

  // Outer wrapper must not dim or block clicks to the underlying Command Center UI.
  assert.match(
    rendered,
    /\.fa-copilot-overlay-backdrop\s*\{[^}]*background:\s*transparent;[^}]*pointer-events:\s*none;/s,
  );
  // Inner floating drawer remains interactive.
  assert.match(rendered, /\.fa-copilot-overlay-drawer\s*\{[^}]*pointer-events:\s*auto;/s);

  // Outer backdrop element has no @click handler (clicking outside never dismisses).
  const backdropChunk = template.strings.find((chunk) =>
    chunk.includes('data-testid="cc-copilot-overlay-backdrop"'),
  );
  assert.ok(backdropChunk, 'renders backdrop wrapper');
  assert.equal(backdropChunk.includes('@click='), false, 'backdrop must not bind @click');

  // Explicit Close button (×) still closes the overlay.
  const closeClicks = litBindings(template, /data-testid="cc-copilot-overlay-close"[\s\S]*@click=/);
  assert.equal(closeClicks.length, 1, 'Close button binds @click');
  assert.equal(typeof closeClicks[0], 'function');
  (closeClicks[0] as () => void)();
  assert.equal(host.copilotOverlayOpen, false);
});

test('copilot overlay drawer updates attached page context automatically across route navigations', () => {
  const host = makeHost({ route: 'fleet', copilotOverlayOpen: true });

  const fleetTemplate = withLocation('#fleet', () => renderCopilotOverlayDrawer(host));
  assert.match(
    litText(fleetTemplate),
    /data-testid="cc-copilot-overlay-context-badge"[^>]*>\s*Fleet\s*</,
  );
  assert.match(
    String(litBinding(fleetTemplate, '.screenContextPrefix=')),
    /\[Current screen: Fleet overview \| Link: http:\/\/localhost:5174\/#fleet\]/,
  );

  host.route = 'runs';
  const runsTemplate = withLocation('#runs', () => renderCopilotOverlayDrawer(host));
  assert.match(
    litText(runsTemplate),
    /data-testid="cc-copilot-overlay-context-badge"[^>]*>\s*Runs\s*</,
  );
  assert.match(
    String(litBinding(runsTemplate, '.screenContextPrefix=')),
    /\[Current screen: Runs \| Link: http:\/\/localhost:5174\/#runs\]/,
  );

  host.route = 'prs';
  const prTemplate = withLocation('#prs?pr=48322', () => renderCopilotOverlayDrawer(host));
  assert.match(
    litText(prTemplate),
    /data-testid="cc-copilot-overlay-context-badge"[^>]*>\s*PR #48322\s*</,
  );
  assert.match(
    String(litBinding(prTemplate, '.screenContextPrefix=')),
    /\[Current screen: PR #48322 \| Link: http:\/\/localhost:5174\/#prs\?pr=48322\]/,
  );

  host.route = 'plan';
  const planTemplate = withLocation('#plan', () => renderCopilotOverlayDrawer(host));
  assert.match(
    litText(planTemplate),
    /data-testid="cc-copilot-overlay-context-badge"[^>]*>\s*Plan\s*</,
  );
  assert.equal(host.copilotOverlayOpen, true);
});

test('openQuickAsksSettings keeps Co-Pilot overlay open while openFullCopilot closes it', () => {
  navigatedHashes.length = 0;
  const host = makeHost({ route: 'fleet', copilotOverlayOpen: true });

  openQuickAsksSettings(host);
  assert.equal(navigatedHashes.at(-1), '#config/settings?section=quick-asks');
  assert.equal(host.route, 'config');
  assert.equal(host.configParam, 'settings');
  assert.equal(host.copilotOverlayOpen, true, 'browsing to Quick Asks settings keeps overlay open');

  openFullCopilot(host);
  assert.equal(navigatedHashes.at(-1), '#copilot?copilotTarget=copilot');
  assert.equal(host.route, 'copilot');
  assert.equal(host.copilotOverlayOpen, false, 'expanding to full #copilot closes overlay');
});

test('copilot overlay header offers a one-click Open full view that closes the drawer and opens #copilot', () => {
  navigatedHashes.length = 0;
  const host = makeHost({ route: 'fleet', copilotOverlayOpen: true });
  const template = withLocation('#fleet', () => renderCopilotOverlayDrawer(host));
  assert.match(litText(template), /data-testid="cc-copilot-overlay-expand"[^>]*>\s*Open full view/);
  const expandClicks = litBindings(
    template,
    /data-testid="cc-copilot-overlay-expand"[\s\S]*@click=/,
  );
  assert.equal(expandClicks.length, 1);
  (expandClicks[0] as () => void)();
  assert.equal(host.copilotOverlayOpen, false);
  assert.equal(host.route, 'copilot');
  assert.equal(navigatedHashes.at(-1), '#copilot?copilotTarget=copilot');
});

test('copilot overlay header renders New session, honors shared rotate-enabled state, and surfaces fallback errors visibly', async () => {
  let panelRotates = 0;
  const fakePanel = Object.assign(Object.create(null), {
    rotateSession: async () => {
      panelRotates += 1;
    },
  });
  const hostWithPanel = makeHost({
    route: 'fleet',
    copilotOverlayOpen: true,
    querySelector: ((selector: string) =>
      selector === '.fa-copilot-overlay-drawer chat-panel'
        ? fakePanel
        : null) as AppShellHost['querySelector'],
  });
  const template = withLocation('#fleet', () => renderCopilotOverlayDrawer(hostWithPanel));
  assert.match(litText(template), /data-testid="copilot-new-session"[^>]*>\s*Rotate\s*</);
  const rotateClick = litButtonClick(template, 'copilot-new-session');
  assert.equal(typeof rotateClick, 'function');
  await rotateClick!();
  assert.equal(panelRotates, 1);

  // Starting/stopping runtime disables New session consistently via shared canRotateCopilotSession.
  const startingHost = makeHost({
    route: 'fleet',
    copilotOverlayOpen: true,
    pinnedCopilotSession: { status: 'starting' } as AppShellHost['pinnedCopilotSession'],
  });
  const startingTemplate = withLocation('#fleet', () => renderCopilotOverlayDrawer(startingHost));
  const disabledBindings = litBindings(
    startingTemplate,
    /data-testid="copilot-new-session"[\s\S]*?\?disabled=/,
  );
  assert.equal(disabledBindings[0], true);

  // When no panel is mounted, falls back to copilot.start({ mode: 'rotate', reason: 'operator-requested' })
  gatewayRequests.length = 0;
  gatewayRequestError = null;
  const bareHost = makeHost({ route: 'fleet', copilotOverlayOpen: true });
  const bareTemplate = withLocation('#fleet', () => renderCopilotOverlayDrawer(bareHost));
  const bareClick = litButtonClick(bareTemplate, 'copilot-new-session');
  assert.equal(typeof bareClick, 'function');
  await bareClick!();
  assert.deepEqual(gatewayRequests, [
    { method: 'copilot.start', params: { mode: 'rotate', reason: 'operator-requested' } },
  ]);

  // Fallback RPC errors render visibly inside the drawer (never console-only).
  gatewayRequestError = new Error('Cannot rotate Co-Pilot while a turn is active');
  try {
    await bareClick!();
  } finally {
    gatewayRequestError = null;
  }
  const errorTemplate = withLocation('#fleet', () => renderCopilotOverlayDrawer(bareHost));
  assert.match(
    litText(errorTemplate),
    /data-testid="copilot-overlay-error"[\s\S]*Cannot rotate Co-Pilot while a turn is active/,
  );
});

test('reopening the Co-Pilot drawer always lands on the primary, not a sidekick left selected', () => {
  const host = makeHost({
    copilotOverlayOpen: false,
    quickActionsOpen: true,
    copilotDrawerTarget: 'sidekick:local:s-1',
  });
  setCopilotOverlayOpen(host, true);
  assert.equal(host.copilotDrawerTarget, 'primary');
  assert.equal(host.quickActionsOpen, false);
  assert.equal(host.copilotOverlayOpen, true);
});
